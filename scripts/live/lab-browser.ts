import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSmartState, TESTNET_POLICIES, TESTNET_READ_SOURCE } from "@motion-carried/core";
import { findChrome, launchBrowser, serveApp, sleep } from "./browser.js";
import { decodeEvidence } from "./checks.js";
import { repoPath } from "./repo.js";
import { allOnChain, finish, network, server, setup, skip, step } from "./support.js";
import { addVirtualAuthenticator } from "./virtual-authenticator.js";

/**
 * Drives the built web app in a real Chromium with a virtual authenticator (the
 * browser's own WebAuthn code, a software key store) and runs the passkey lab end to
 * end on testnet: registration, treasury deployment, a payment approved by two passkeys,
 * a refused single approval, and the safe template setup with passkey approvals.
 *
 * Needs a Chrome or Chromium binary: CHROME_PATH, or a Chrome in the puppeteer cache (see
 * browser.ts). Optional CAPTURE_TO writes the browser's raw WebAuthn answers (public data) to a
 * file for use as a test vector.
 */

const chrome = findChrome();
if (!chrome) {
  // Without a browser the check cannot run: it says so as a skipped claim, never as a pass or a failure.
  skip(
    "the web app's passkey lab runs in a real Chromium with a virtual authenticator: registration, a treasury of three passkeys, a payment approved by two, a single approval refused, and the safe template",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish("browser lab");
}
const distDir = repoPath("packages", "web", "dist");
if (!existsSync(join(distDir, "index.html"))) {
  console.error(
    "Build the web app with the lab pages first: VITE_LAB=on npm run build -w @motion-carried/web",
  );
  process.exit(2);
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

const app = await serveApp(distDir);
const browser = await launchBrowser(chrome);
const tab = await browser.newTab();
const page = <T = Record<string, unknown>>(method: string, params: object = {}): Promise<T> =>
  tab.send<T>(method, params);
const evaluate = <T>(expression: string): Promise<T> => tab.evaluate<T>(expression);
const click = (selector: string): Promise<boolean> => tab.click(selector);

const count = (cls: string): Promise<number> =>
  evaluate<number>(`document.querySelectorAll('#log .${cls}').length`);
const logText = (): Promise<string> =>
  evaluate<string>(`document.querySelector('#log')?.innerText ?? ''`);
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
    // Idle is read first: the counts read after it are then the final ones.
    const idle = await evaluate<boolean>(
      `document.querySelector('#log')?.dataset.busy === 'false'`,
    );
    const now = { pass: await count("pass"), fail: await count("fail") };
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

/** The passkeys the browser has answered with so far, one entry per answer. */
const answered = (): Promise<string[]> =>
  evaluate<string[]>(
    `(window.__captured ?? []).filter((c) => c.kind === "get").map((c) => c.credentialId)`,
  );

/** Send the drafted payment with two approvals: two passkeys answered, and the chain has it. */
async function payWithTwo(): Promise<string> {
  const before = (await answered()).length;
  const out = await act("#btn-execute", "execute", 2);
  const hash = /explorer\/testnet\/tx\/([0-9a-f]{64})/.exec(out)?.[1];
  if (!hash) throw new Error(`no transaction was submitted: ${out.slice(0, 300)}`);
  const used = (await answered()).slice(before);
  if (used.length !== 2 || new Set(used).size !== 2)
    throw new Error(`${used.length} passkey answers from ${new Set(used).size} passkeys`);
  await allOnChain([hash]);
  return out.slice(0, 260);
}

async function openLab(): Promise<void> {
  await tab.goto(`http://localhost:${app.port}/lab/passkeys`);
  await page("Page.bringToFront");
  await tab.waitForSelector("#btn-register", 15_000).catch(() => {
    throw new Error("The lab page did not load");
  });
}

await page("Emulation.setFocusEmulationEnabled", { enabled: true });
await page("Page.addScriptToEvaluateOnNewDocument", { source: CAPTURE });
const authenticatorId = await addVirtualAuthenticator(tab);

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
    payWithTwo,
  );
  await step("browser: a single approval is refused with a plain message", async () => {
    const out = await act("#btn-one", "one approval", 1);
    if (!/refused as expected: Not enough signers approved\./.test(out))
      throw new Error(`not refused for the threshold: ${out.slice(0, 300)}`);
    return out.slice(0, 300);
  });
}

async function safeRun(): Promise<void> {
  // The virtual authenticator stores at most three discoverable credentials, so start it empty.
  await page("WebAuthn.clearCredentials", { authenticatorId });
  await openLab();
  for (let i = 1; i <= 3; i++) {
    await setup(`browser (safe): register passkey signer-${i}`, async () =>
      (await act("#btn-register", `register ${i}`)).slice(0, 120),
    );
  }
  await setup("browser (safe): create and fund the payer", async () =>
    (await act("#btn-payer", "payer")).slice(0, 120),
  );
  let payoutId: number | undefined;
  await step(
    "browser (safe): safe template setup approved by passkeys, no Default rule left",
    async () => {
      const before = (await answered()).length;
      const out = await act("#btn-deploy-safe", "safe setup", 3, 600_000);
      const account = /\b(C[A-Z2-7]{55}),/.exec(out)?.[1];
      if (!account) throw new Error(`no treasury: ${out.slice(0, 300)}`);
      if ((await answered()).length === before) throw new Error("no passkey was asked");
      // The rules as this check reads them from the chain, not as the page lists them.
      const state = await readSmartState(
        server,
        network,
        account,
        TESTNET_READ_SOURCE,
        TESTNET_POLICIES,
        {},
      );
      const left = state.rules.filter((r) => r.scope.kind === "default" || r.id === 0);
      if (state.rules.length === 0 || left.length > 0)
        throw new Error(`rules on chain: ${state.rules.map((r) => `${r.id} ${r.name}`)}`);
      payoutId = state.rules.find((r) => r.name === "payout XLM")?.id;
      return out.slice(0, 300);
    },
  );
  const rules = await evaluate<string>(`document.querySelector('#account')?.innerText ?? ''`);
  await step("browser (safe): the rules on screen are governance and payout only", async () => {
    const names = [...rules.matchAll(/rule \d+ "([^"]*)"/g)].map((m) => m[1]).sort();
    if (/Default|rule 0/.test(rules) || names.join() !== "governance,payout XLM")
      throw new Error(`the rules shown are not governance and payout: ${rules}`);
    return rules.replace(/\s+/g, " ").slice(0, 300);
  });
  await step(
    "browser (safe): fund, draft and pay under the payout rule with two passkeys",
    async () => {
      await act("#btn-fund", "fund");
      const draft = await act("#btn-draft", "draft");
      if (payoutId === undefined || !new RegExp(`rule ids ${payoutId}\\b`).test(draft))
        throw new Error(`not drafted under payout rule ${payoutId}: ${draft.slice(0, 200)}`);
      return payWithTwo();
    },
  );
}

async function walletPageRun(): Promise<void> {
  // No extension is installed here, so connecting must fail with a clear message and nothing must throw.
  await tab.goto(`http://localhost:${app.port}/lab/wallet`);
  await tab.waitForSelector("#btn-connect", 15_000).catch(() => undefined);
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
  console.error(tab.problems.join("\n"));
} finally {
  await browser.close();
  await app.close();
}
finish("browser lab");
