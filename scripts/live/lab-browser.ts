import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, normalize } from "node:path";
import { decodeEvidence } from "./checks.js";
import { repoPath } from "./repo.js";
import { scratchDir } from "./scratch.js";
import { finish, setup, skip, step } from "./support.js";

/**
 * Drives the built web app in a real Chromium with a virtual authenticator (the
 * browser's own WebAuthn code, a software key store) and runs the passkey lab end to
 * end on testnet: registration, treasury deployment, a payment approved by two passkeys,
 * a refused single approval, and the safe template setup with passkey approvals.
 *
 * Needs a Chrome or Chromium binary: set CHROME_PATH. Optional CAPTURE_TO writes the
 * browser's raw WebAuthn answers (public data) to a file for use as a test vector.
 */

const chrome = process.env.CHROME_PATH;
if (!chrome || !existsSync(chrome)) {
  // Without a browser the check cannot run: it says so as a skipped claim, never as a pass or a failure.
  skip(
    "the web app's passkey lab runs in a real Chromium with a virtual authenticator: registration, a treasury of three passkeys, a payment approved by two, a single approval refused, and the safe template",
    "no Chrome or Chromium binary: set CHROME_PATH to one and run it again",
  );
  finish("browser lab");
}
const distDir = repoPath("packages", "web", "dist");
if (!existsSync(join(distDir, "index.html"))) {
  console.error("Build the web app first: npm run build -w @motion-carried/web");
  process.exit(2);
}

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
};

function serve(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/")).replace(
      /^(\.\.[/\\])+/,
      "",
    );
    let file = join(distDir, path);
    if (!extname(path) || !existsSync(file)) file = join(distDir, "index.html");
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: typeof addr === "object" && addr ? addr.port : 0 });
    });
  });
}

class Cdp {
  private nextId = 0;
  private readonly waiting = new Map<
    number,
    { ok: (v: unknown) => void; err: (e: Error) => void }
  >();
  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id === undefined) return;
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.err(new Error(msg.error.message));
      else w.ok(msg.result);
    });
  }
  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)));
      ws.addEventListener("error", () => reject(new Error("Could not reach the browser")));
    });
  }
  send<T = Record<string, unknown>>(
    method: string,
    params: object = {},
    sessionId?: string,
  ): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((ok, err) => {
      this.waiting.set(id, { ok: ok as (v: unknown) => void, err });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close(): void {
    this.ws.close();
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function launch(): Promise<{ proc: ChildProcess; cdp: Cdp }> {
  // The browser profile is removed when the run ends.
  const dir = scratchDir("chrome").dir;
  const proc = spawn(
    chrome as string,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${dir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = join(dir, "DevToolsActivePort");
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(200);
  if (!existsSync(portFile)) throw new Error("The browser did not start");
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
  return { proc, cdp: await Cdp.connect(`ws://127.0.0.1:${port}${path}`) };
}

const CAPTURE = `
(() => {
  window.__captured = [];
  const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b)));
  const create = navigator.credentials.create.bind(navigator.credentials);
  const get = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.create = async (o) => {
    const c = await create(o);
    window.__captured.push({
      kind: "create",
      rpId: o.publicKey.rp.id,
      origin: location.origin,
      credentialId: b64(c.rawId),
      attestationObject: b64(c.response.attestationObject),
      clientDataJSON: b64(c.response.clientDataJSON),
      publicKeySpki: c.response.getPublicKey ? b64(c.response.getPublicKey()) : null,
      transports: c.response.getTransports ? c.response.getTransports() : [],
    });
    return c;
  };
  navigator.credentials.get = async (o) => {
    const c = await get(o);
    window.__captured.push({
      kind: "get",
      rpId: o.publicKey.rpId,
      origin: location.origin,
      credentialId: b64(c.rawId),
      authenticatorData: b64(c.response.authenticatorData),
      clientDataJSON: b64(c.response.clientDataJSON),
      signature: b64(c.response.signature),
      userHandle: c.response.userHandle ? b64(c.response.userHandle) : null,
    });
    return c;
  };
})();
`;

const { server, port } = await serve();
const { proc, cdp } = await launch();
const target = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
  targetId: target.targetId,
  flatten: true,
});
const sid = attached.sessionId;
const page = <T = unknown>(method: string, params: object = {}) => cdp.send<T>(method, params, sid);

async function evaluate<T>(expression: string): Promise<T> {
  const r = await page<{
    result: { value: T };
    exceptionDetails?: { exception?: { description?: string } };
  }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails)
    throw new Error(r.exceptionDetails.exception?.description ?? "script error");
  return r.result.value;
}

const count = (cls: string): Promise<number> =>
  evaluate<number>(`document.querySelectorAll('#log .${cls}').length`);
const logText = (): Promise<string> =>
  evaluate<string>(`document.querySelector('#log')?.innerText ?? ''`);
const click = (sel: string): Promise<boolean> =>
  evaluate<boolean>(
    `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.disabled) return false; e.click(); return true; })()`,
  );

/** Click a button, answer passkey prompts while they appear, and wait for the next PASS or FAIL line. */
async function act(
  sel: string,
  label: string,
  approvalsPerPrompt = 0,
  timeoutMs = 240_000,
): Promise<string> {
  const before = { pass: await count("pass"), fail: await count("fail") };
  if (!(await click(sel))) throw new Error(`${label}: the button ${sel} is not available`);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (approvalsPerPrompt > 0) {
      const have = await evaluate<number | null>(
        `document.querySelector('#prompt') ? Number(document.querySelector('#approval-count').textContent) : null`,
      );
      if (have !== null) {
        await click(`#btn-approve-${have}`);
        // Wait for this answer to land (count changes, or the prompt closes) before clicking again.
        for (let i = 0; i < 60; i++) {
          await sleep(250);
          const now = await evaluate<number | null>(
            `document.querySelector('#prompt') ? Number(document.querySelector('#approval-count').textContent) : null`,
          );
          const error = await evaluate<string>(
            `document.querySelector('#prompt .warn')?.innerText ?? ''`,
          );
          if (now !== have || error) break;
        }
        continue;
      }
    }
    const now = { pass: await count("pass"), fail: await count("fail") };
    const idle = await evaluate<boolean>(
      `document.querySelector('#log')?.dataset.busy === 'false'`,
    );
    if (now.fail > before.fail) {
      const text = await logText();
      throw new Error(
        `${label} failed: ${text
          .split("\n")
          .filter((l) => l.startsWith("FAIL"))
          .pop()}`,
      );
    }
    if (idle && now.pass > before.pass) {
      const lines = (await logText()).split("\n").filter((l) => l.startsWith("PASS"));
      return lines[lines.length - 1] ?? "";
    }
    await sleep(500);
  }
  throw new Error(`${label}: timed out`);
}

async function openLab(): Promise<void> {
  // Mark the current document so the wait below cannot be satisfied by the page being left.
  await evaluate("window.__stale = true");
  await page("Page.navigate", { url: `http://localhost:${port}/lab/passkeys` });
  await page("Page.bringToFront");
  for (let i = 0; i < 50; i++) {
    if (
      await evaluate<boolean>(
        `window.__stale === undefined && !!document.querySelector('#btn-register')`,
      )
    )
      return;
    await sleep(300);
  }
  throw new Error("The lab page did not load");
}

const consoleErrors: string[] = [];
await page("Runtime.enable");
await page("Page.enable");
await page("Emulation.setFocusEmulationEnabled", { enabled: true });
await page("Page.addScriptToEvaluateOnNewDocument", { source: CAPTURE });
await page("WebAuthn.enable");
const authenticator = await page<{ authenticatorId: string }>("WebAuthn.addVirtualAuthenticator", {
  options: {
    protocol: "ctap2",
    ctap2Version: "ctap2_1",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
  },
});

async function quickRun(): Promise<void> {
  await openLab();
  for (let i = 1; i <= 3; i++) {
    await setup(`browser: register passkey signer-${i}`, async () =>
      (await act("#btn-register", `register ${i}`)).slice(0, 200),
    );
  }
  await setup("browser: create and fund the payer", async () =>
    (await act("#btn-payer", "payer")).slice(0, 160),
  );
  await setup("browser: deploy the treasury with three passkey signers (2 approvals)", async () =>
    (await act("#btn-deploy-quick", "deploy")).slice(0, 220),
  );
  await setup("browser: fund the treasury", async () =>
    (await act("#btn-fund", "fund")).slice(0, 200),
  );
  await step("browser: draft a transfer and show the decode", async () => {
    const out = await act("#btn-draft", "draft");
    const decode = await evaluate<string>(`document.querySelector('#decode')?.innerText ?? ''`);
    if (!/Send 1 XLM/.test(decode))
      throw new Error(`the decode does not state the payment: ${decode.slice(0, 200)}`);
    return `${out.slice(0, 120)} | decode: ${decodeEvidence(decode)}`;
  });
  await step(
    "browser: two different passkeys approve, the network accepts, tx submitted",
    async () => (await act("#btn-execute", "execute", 2)).slice(0, 260),
  );
  await step("browser: a single approval is refused with a plain message", async () =>
    (await act("#btn-one", "one approval", 1)).slice(0, 300),
  );
}

async function safeRun(): Promise<void> {
  // The virtual authenticator stores at most three discoverable credentials, so start it empty.
  await page("WebAuthn.clearCredentials", { authenticatorId: authenticator.authenticatorId });
  await openLab();
  for (let i = 1; i <= 3; i++) {
    await setup(`browser (safe): register passkey signer-${i}`, async () =>
      (await act("#btn-register", `register ${i}`)).slice(0, 120),
    );
  }
  await setup("browser (safe): create and fund the payer", async () =>
    (await act("#btn-payer", "payer")).slice(0, 120),
  );
  await step(
    "browser (safe): safe template setup approved by passkeys, no Default rule left",
    async () => (await act("#btn-deploy-safe", "safe setup", 3, 600_000)).slice(0, 300),
  );
  const rules = await evaluate<string>(`document.querySelector('#account')?.innerText ?? ''`);
  await step("browser (safe): the rules on screen are governance and payout only", async () => {
    if (/Default|rule 0/.test(rules)) throw new Error(`a Default rule is shown: ${rules}`);
    return rules.replace(/\s+/g, " ").slice(0, 300);
  });
  await step(
    "browser (safe): fund, draft and pay under the payout rule with two passkeys",
    async () => {
      await act("#btn-fund", "fund");
      await act("#btn-draft", "draft");
      return (await act("#btn-execute", "execute", 2)).slice(0, 260);
    },
  );
}

async function walletPageRun(): Promise<void> {
  // No extension is installed here, so connecting must fail with a clear message and nothing must throw.
  await evaluate("window.__stale = true");
  await page("Page.navigate", { url: `http://localhost:${port}/lab/wallet` });
  for (let i = 0; i < 50; i++) {
    if (
      await evaluate<boolean>(
        `window.__stale === undefined && !!document.querySelector('#btn-connect')`,
      )
    )
      break;
    await sleep(300);
  }
  await step(
    "browser: the wallet page without the extension refuses with a clear message",
    async () => {
      await click("#btn-connect");
      for (let i = 0; i < 60; i++) {
        const text = await logText();
        if (/FAIL/.test(text)) {
          if (!/Varial extension was not found/.test(text))
            throw new Error(`unclear message: ${text}`);
          return text.replace(/\s+/g, " ").slice(0, 200);
        }
        await sleep(500);
      }
      throw new Error("no answer from the wallet page");
    },
  );
}

try {
  if (process.env.ONLY === "wallet") {
    await walletPageRun();
  }
  if (process.env.ONLY !== "safe" && process.env.ONLY !== "wallet") await quickRun();
  if (process.env.ONLY !== "quick" && process.env.ONLY !== "wallet") await safeRun();
  if (!process.env.ONLY) await walletPageRun();
  const captured = await evaluate<unknown[]>("window.__captured ?? []");
  if (process.env.CAPTURE_TO) {
    writeFileSync(process.env.CAPTURE_TO, `${JSON.stringify(captured, null, 2)}\n`);
    console.log(`     captured ${captured.length} browser answers to ${process.env.CAPTURE_TO}`);
  }
} catch (e) {
  console.error(String(e));
  console.error(await logText().catch(() => ""));
  console.error(consoleErrors.join("\n"));
} finally {
  cdp.close();
  proc.kill();
  server.close();
}
finish("browser lab");
