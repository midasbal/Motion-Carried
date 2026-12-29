import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import { scratchDir } from "./scratch.js";

/**
 * A headless Chrome driven over the DevTools protocol, with no browser library: the live checks
 * that need a real browser (the passkey lab, the web app's read pages) share this one helper. A
 * check never depends on where Chrome is installed: `findChrome` looks, and a check that finds
 * none records a SKIP with the reason.
 */

// ------------------------------------------------------------------ finding a browser

/** The numeric parts of a puppeteer cache folder name such as `linux-158.0.8127.88`. */
const versionOf = (folder: string): number[] =>
  (folder.split("-").pop() ?? "").split(".").map((n) => Number.parseInt(n, 10) || 0);

function newerFirst(a: string, b: string): number {
  const x = versionOf(a);
  const y = versionOf(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (y[i] ?? 0) - (x[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The Chrome to use: the file named by CHROME_PATH, else the newest Chrome in the puppeteer cache
 * (PUPPETEER_CACHE_DIR, default ~/.cache/puppeteer), else its headless shell. Nothing is installed
 * and nothing is looked for anywhere else; undefined when there is none.
 */
export function findChrome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | undefined {
  if (env.CHROME_PATH && existsSync(env.CHROME_PATH)) return env.CHROME_PATH;
  const cache = env.PUPPETEER_CACHE_DIR ?? join(home, ".cache", "puppeteer");
  const kinds = [
    ["chrome", "chrome-linux64", "chrome"],
    ["chrome-headless-shell", "chrome-headless-shell-linux64", "chrome-headless-shell"],
  ] as const;
  for (const [product, folder, binary] of kinds) {
    const root = join(cache, product);
    if (!existsSync(root)) continue;
    for (const version of readdirSync(root).sort(newerFirst)) {
      const file = join(root, version, folder, binary);
      if (existsSync(file)) return file;
    }
  }
  return undefined;
}

// ------------------------------------------------------------------ the protocol

type EventHandler = (params: Record<string, unknown>, sessionId: string | undefined) => void;

/** A DevTools protocol connection: calls that wait for their answer, and events by method name. */
export class Cdp {
  private nextId = 0;
  private readonly waiting = new Map<
    number,
    { ok: (v: unknown) => void; err: (e: Error) => void }
  >();
  private readonly handlers = new Map<string, EventHandler[]>();

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id === undefined) {
        for (const h of this.handlers.get(msg.method ?? "") ?? [])
          h(msg.params ?? {}, msg.sessionId);
        return;
      }
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.err(new Error(msg.error.message));
      else w.ok(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const w of this.waiting.values()) w.err(new Error("The browser closed the connection"));
      this.waiting.clear();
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

  on(method: string, handler: EventHandler): void {
    this.handlers.set(method, [...(this.handlers.get(method) ?? []), handler]);
  }

  close(): void {
    this.ws.close();
  }
}

/** Every time a page's own Try again button was used by a claim, with what the page showed at that moment. */
export const retriesUsed: string[] = [];

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ launching

export interface Browser {
  readonly cdp: Cdp;
  newTab(): Promise<Tab>;
  /** A tab in a browser context of its own: no storage, no authenticator and no sign-in shared with any other tab. */
  newIsolatedTab(): Promise<Tab>;
  /** Close the connection, stop the browser and remove its scratch profile. */
  close(): Promise<void>;
}

/** Start a headless Chrome with a scratch profile that is removed when the browser is closed. */
export async function launchBrowser(chrome: string | undefined = findChrome()): Promise<Browser> {
  if (!chrome) throw new Error("There is no Chrome to start: set CHROME_PATH");
  const profile = scratchDir("chrome");
  // Chrome keeps certificate and crash files under the home folder: it gets the profile's instead.
  const home = {
    HOME: profile.dir,
    XDG_CONFIG_HOME: profile.dir,
    XDG_CACHE_HOME: profile.dir,
    XDG_DATA_HOME: profile.dir,
  };
  const proc: ChildProcess = spawn(
    chrome,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile.dir}`,
      "about:blank",
    ],
    // Its own process group, so the helper processes that write into the profile are stopped with it.
    { stdio: "ignore", env: { ...process.env, ...home }, detached: true },
  );
  const stopGroup = (signal: NodeJS.Signals): void => {
    try {
      if (proc.pid !== undefined) process.kill(-proc.pid, signal);
    } catch {
      proc.kill(signal);
    }
  };
  const stop = (): void => stopGroup("SIGTERM");
  process.once("exit", stop);
  const portFile = profile.path("DevToolsActivePort");
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(200);
  if (!existsSync(portFile)) {
    stop();
    profile.remove();
    throw new Error("The browser did not start");
  }
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
  const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
  return {
    cdp,
    newTab: () => Tab.open(cdp),
    async newIsolatedTab() {
      const made = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext");
      return Tab.open(cdp, made.browserContextId);
    },
    async close() {
      const exited = new Promise<void>((r) => proc.once("exit", () => r()));
      // Asking the browser to quit lets it finish writing its profile; a signal alone can leave it running for a while.
      await cdp.send("Browser.close").catch(() => undefined);
      cdp.close();
      await Promise.race([exited, sleep(5000)]);
      if (proc.exitCode === null && proc.signalCode === null) {
        stopGroup("SIGKILL");
        await Promise.race([exited, sleep(5000)]);
      }
      // The helpers may outlive the main process by a moment: stop what is left of the group.
      stopGroup("SIGKILL");
      await sleep(300);
      process.removeListener("exit", stop);
      profile.remove();
    },
  };
}

// ------------------------------------------------------------------ one page

/**
 * A network answer with an error status is logged by the browser for every failed fetch, and an
 * answer such as "not found" is a normal one for the app: it is kept apart from real problems.
 */
export function isStatusNoise(source: string, text: string): boolean {
  return source === "network" && /status of \d{3}/.test(text);
}

/**
 * Runs in every document before its own scripts: a blocked request or script is said out loud, and
 * every 32-byte block of randomness the page asks for is remembered, so a claim can find the seed of
 * a paying key the page made (the seed whose public key the faucet was asked to fund) and look for it.
 */
const REPORT_VIOLATIONS = `
  addEventListener("securitypolicyviolation", (e) =>
    console.error("CSP violation: " + e.violatedDirective + " blocked " + e.blockedURI));
  (() => {
    window.__random32 = [];
    const original = crypto.getRandomValues.bind(crypto);
    crypto.getRandomValues = (a) => {
      const r = original(a);
      if (a && a.byteLength === 32) {
        window.__random32.push(Array.from(new Uint8Array(a.buffer, a.byteOffset, 32)));
      }
      return r;
    };
  })();
`;

/** One request the page sent: where, how, and what it carried. */
export interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly body: string;
  /** When the page sent it (milliseconds since the epoch). */
  readonly at: number;
  /** When its answer was complete or it failed; absent while it is still open. */
  ended?: number;
}

export class Tab {
  /** Console errors, uncaught exceptions and CSP violations seen since the tab opened. */
  readonly problems: string[] = [];
  /** Failed loads that carry an HTTP status (a 404 the app expects); not problems. */
  readonly statusErrors: string[] = [];
  /** Every request the page sent since the tab opened, with its body. */
  readonly requests: SentRequest[] = [];
  /** What each question the page asked before it was left said (a confirm or a leave prompt). */
  readonly dialogs: string[] = [];
  /** Answer no to those questions instead of yes. */
  refuseDialogs = false;

  private targetOf = "";

  private constructor(
    private readonly cdp: Cdp,
    private readonly session: string,
  ) {}

  /** Close this tab the way a person does: without letting its page finish what it was doing. */
  async close(): Promise<void> {
    await this.cdp.send("Target.closeTarget", { targetId: this.targetOf });
  }

  static async open(cdp: Cdp, browserContextId?: string): Promise<Tab> {
    const target = await cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      ...(browserContextId ? { browserContextId } : {}),
    });
    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    const tab = new Tab(cdp, attached.sessionId);
    tab.targetOf = target.targetId;
    tab.listen();
    await tab.send("Runtime.enable");
    await tab.send("Page.enable");
    await tab.send("Log.enable");
    await tab.send("Network.enable");
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: REPORT_VIOLATIONS });
    return tab;
  }

  private listen(): void {
    const mine = (id: string | undefined): boolean => id === this.session;
    this.cdp.on("Runtime.consoleAPICalled", (p, id) => {
      if (!mine(id) || p.type !== "error") return;
      const args = (p.args as { value?: unknown; description?: string }[]) ?? [];
      this.problems.push(
        `console.error: ${args.map((a) => String(a.value ?? a.description ?? "")).join(" ")}`,
      );
    });
    this.cdp.on("Runtime.exceptionThrown", (p, id) => {
      if (!mine(id)) return;
      const d = p.exceptionDetails as { text?: string; exception?: { description?: string } };
      this.problems.push(`exception: ${d.exception?.description ?? d.text ?? "unknown"}`);
    });
    // A page that asks before it is left shows a dialog; the check leaves it, so the dialog is accepted
    // (unless a claim set refuseDialogs: it is answering no, as a person pressing Cancel does). What it said is kept.
    this.cdp.on("Page.javascriptDialogOpening", (p, id) => {
      if (!mine(id)) return;
      this.dialogs.push(String(p.message ?? ""));
      void this.send("Page.handleJavaScriptDialog", { accept: !this.refuseDialogs }).catch(
        () => undefined,
      );
    });
    const open = new Map<string, SentRequest>();
    this.cdp.on("Network.requestWillBeSent", (p, id) => {
      if (!mine(id)) return;
      const r = p.request as { url: string; method: string; postData?: string };
      const sent: SentRequest = {
        url: r.url,
        method: r.method,
        body: r.postData ?? "",
        at: Date.now(),
      };
      this.requests.push(sent);
      if (typeof p.requestId === "string") open.set(p.requestId, sent);
    });
    const ended = (p: Record<string, unknown>, id?: string): void => {
      if (!mine(id)) return;
      const sent = typeof p.requestId === "string" ? open.get(p.requestId) : undefined;
      if (sent && sent.ended === undefined) sent.ended = Date.now();
    };
    this.cdp.on("Network.loadingFinished", ended);
    this.cdp.on("Network.loadingFailed", ended);
    this.cdp.on("Log.entryAdded", (p, id) => {
      const e = p.entry as { level: string; source: string; text: string; url?: string };
      if (!mine(id) || e.level !== "error") return;
      const line = `${e.source}: ${e.text}${e.url ? ` (${e.url})` : ""}`;
      (isStatusNoise(e.source, e.text) ? this.statusErrors : this.problems).push(line);
    });
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.session);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const r = await this.send<{
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? "script error");
    return r.result.value;
  }

  /** Open a page and return once its document has loaded (the mark keeps the page just left from answering). */
  async goto(url: string): Promise<void> {
    await this.evaluate("window.__stale = true");
    const r = await this.send<{ errorText?: string }>("Page.navigate", { url });
    if (r.errorText) throw new Error(`Could not open ${url}: ${r.errorText}`);
    await this.waitFor(
      "window.__stale === undefined && document.readyState !== 'loading'",
      `${url} to load`,
    );
  }

  /** Poll an expression until it is truthy and return its value; a page that is mid navigation counts as not yet. */
  async waitFor<T = boolean>(expression: string, what: string, timeoutMs = 30_000): Promise<T> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const value = await this.evaluate<T>(expression).catch(() => undefined);
      if (value) return value;
      await sleep(150);
    }
    throw new Error(`Timed out waiting for ${what}${await this.pageDump()}`);
  }

  /**
   * `waitFor`, except that a read the page itself gave up on, or one that is still waiting after
   * `retryAfterMs`, is asked again once through the page's own Try again button. The use is logged
   * and kept in `retriesUsed`, so a slow network shows as evidence of the page's waiting behaviour and
   * never as a quiet pass.
   */
  async waitForOrRetry<T = boolean>(
    expression: string,
    what: string,
    timeoutMs = 120_000,
    retryAfterMs = 40_000,
  ): Promise<T> {
    const started = Date.now();
    const end = started + timeoutMs;
    let retried = false;
    while (Date.now() < end) {
      if (!retried) {
        const seen = await this.evaluate<{ gaveUp: boolean; waiting: boolean; button: boolean }>(
          `(() => ({
            gaveUp: /did not answer within/.test(document.body?.innerText ?? ''),
            waiting: !!document.querySelector('[data-testid="still-waiting"]'),
            button: !!document.querySelector('[data-testid="retry"]'),
          }))()`,
        ).catch(() => undefined);
        const slow = seen?.waiting && Date.now() - started >= retryAfterMs;
        if (seen?.button && (seen.gaveUp || slow)) {
          const line = await this.pageDump();
          await this.evaluate(`document.querySelector('[data-testid="retry"]').click()`);
          retried = true;
          const note = `Retry used once while waiting for ${what}, after ${Math.round((Date.now() - started) / 1000)} s${line}`;
          retriesUsed.push(note);
          console.log(note);
          continue;
        }
      }
      const value = await this.evaluate<T>(expression).catch(() => undefined);
      if (value) return value;
      await sleep(150);
    }
    throw new Error(`Timed out waiting for ${what}${await this.pageDump()}`);
  }

  /**
   * What the page showed when something timed out: which page (its address), its visible text, the
   * state of every section that has one, the still-waiting line it was showing (or that it showed none)
   * and whether a Try again button was on offer.
   */
  async pageDump(): Promise<string> {
    try {
      const d = await this.evaluate<{
        url: string;
        text: string;
        states: string[];
        waiting: string[];
        retry: number;
      }>(
        `(() => ({
          url: location.pathname + location.search,
          text: (document.body?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 1500),
          states: [...document.querySelectorAll('[data-state]')].slice(0, 40).map((e) => (e.dataset.testid ?? e.tagName.toLowerCase()) + '=' + e.dataset.state),
          waiting: [...document.querySelectorAll('[data-testid="still-waiting"]')].map((e) => (e.textContent ?? '').replace(/\\s+/g, ' ').trim()),
          retry: document.querySelectorAll('[data-testid="retry"]').length,
        }))()`,
      );
      const waiting =
        d.waiting.length > 0
          ? d.waiting.map((w) => `"${w}"`).join(" | ")
          : "none (no still-waiting line was showing)";
      return `\n  stuck on page: ${d.url}\n  still-waiting line: ${waiting}\n  Try again buttons on the page: ${d.retry}\n  page text: ${d.text}\n  section states: ${d.states.join(", ")}`;
    } catch (e) {
      return `\n  (the page could not be read: ${e instanceof Error ? e.message : String(e)})`;
    }
  }

  /** True when the page has a listener of this type on its window (the guard that asks before a page is left). */
  async hasWindowListener(type: string): Promise<boolean> {
    const w = await this.send<{ result: { objectId?: string } }>("Runtime.evaluate", {
      expression: "window",
    });
    const objectId = w.result.objectId;
    if (!objectId) return false;
    const found = await this.send<{ listeners: { type: string }[] }>(
      "DOMDebugger.getEventListeners",
      { objectId },
    );
    return found.listeners.some((l) => l.type === type);
  }

  /** The 32-byte blocks of randomness the page asked for since it loaded (the seeds of the keys it made are among them). */
  async random32(): Promise<number[][]> {
    return this.evaluate<number[][]>("window.__random32 ?? []");
  }

  /** Everything this page's origin keeps: local and session storage and every IndexedDB store, as text (bytes as hex). */
  storageDump(): Promise<string> {
    return this.evaluate<string>(`(async () => {
      const hex = (k, v) =>
        v instanceof Uint8Array ? [...v].map((b) => b.toString(16).padStart(2, '0')).join('')
        : v instanceof ArrayBuffer ? [...new Uint8Array(v)].map((b) => b.toString(16).padStart(2, '0')).join('')
        : v;
      const idb = {};
      const dbs = (await indexedDB.databases?.()) ?? [];
      for (const d of dbs) {
        idb[d.name] = await new Promise((done) => {
          const open = indexedDB.open(d.name);
          open.onerror = () => done('unreadable');
          open.onsuccess = async () => {
            const db = open.result;
            const out = {};
            for (const name of db.objectStoreNames) {
              out[name] = await new Promise((rs) => {
                const q = db.transaction(name).objectStore(name).getAll();
                q.onsuccess = () => rs(q.result);
                q.onerror = () => rs('unreadable');
              });
            }
            db.close();
            done(out);
          };
        });
      }
      return JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, idb }, hex);
    })()`);
  }

  waitForSelector(selector: string, timeoutMs?: number): Promise<boolean> {
    return this.waitFor(
      `!!document.querySelector(${JSON.stringify(selector)})`,
      `${selector} to appear`,
      timeoutMs,
    );
  }

  /** The `data-state` of the first element matching the selector, if there is one. */
  state(selector: string): Promise<string | undefined> {
    return this.evaluate<string | undefined>(
      `document.querySelector(${JSON.stringify(selector)})?.dataset.state`,
    );
  }

  /** Wait until the element says it is no longer loading, and return its final state. */
  async waitSettled(selector: string, timeoutMs = 60_000): Promise<string> {
    return this.waitFor<string>(
      `(() => { const s = document.querySelector(${JSON.stringify(selector)})?.dataset.state; return s && s !== 'loading' ? s : false; })()`,
      `${selector} to finish loading`,
      timeoutMs,
    );
  }

  /** Wait until the element is ready; an element that ends in the error state fails with its text. */
  async waitReady(selector = "main[data-state]", timeoutMs?: number): Promise<void> {
    const state = await this.waitSettled(selector, timeoutMs);
    if (state !== "ready")
      throw new Error(
        `${selector} ended in state ${state}: ${(await this.text(selector)).slice(0, 300)}`,
      );
  }

  /** The text content of the first element matching the selector, empty when there is none. */
  text(selector: string): Promise<string> {
    return this.evaluate<string>(
      `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`,
    );
  }

  /** Put a value in an input or a text area the way typing does, so a page that listens to input events sees it. */
  async fill(selector: string, value: string): Promise<void> {
    const done = await this.evaluate<boolean>(
      `(() => {
        const e = document.querySelector(${JSON.stringify(selector)});
        if (!e) return false;
        const kind = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
        Object.getOwnPropertyDescriptor(kind.prototype, 'value').set.call(e, ${JSON.stringify(value)});
        e.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    );
    if (!done) throw new Error(`There is no ${selector} to fill`);
  }

  /** The value of the first input or text area matching the selector, empty when there is none. */
  value(selector: string): Promise<string> {
    return this.evaluate<string>(
      `document.querySelector(${JSON.stringify(selector)})?.value ?? ''`,
    );
  }

  /** Wait until the element is there and not disabled (a button that waits for a typed confirmation). */
  waitEnabled(selector: string, timeoutMs?: number): Promise<boolean> {
    return this.waitFor(
      `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return !!e && !e.disabled; })()`,
      `${selector} to be enabled`,
      timeoutMs,
    );
  }

  /** Click the first element matching the selector; false when there is none or it is disabled. */
  click(selector: string): Promise<boolean> {
    return this.evaluate<boolean>(
      `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) return false; e.click(); return true; })()`,
    );
  }
}

// ------------------------------------------------------------------ serving a built app

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".txt": "text/plain",
  ".ico": "image/x-icon",
  ".png": "image/png",
};

export interface AppServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

/** A port nothing listens on now, for a server whose address another process must know first. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Serve a built web app on a local port (a free one unless `port` is given) the way the host does:
 * a file that exists is sent as it is, any other path gets index.html (the app's own router
 * answers), and every answer carries the Content-Security-Policy given, if any.
 */
export function serveApp(
  dir: string,
  contentSecurityPolicy?: string,
  port = 0,
  /** Change what a file's answer holds, by the path asked for: a claim that serves a file altered on purpose. */
  alter?: (path: string, body: Buffer) => Buffer,
): Promise<AppServer> {
  const root = normalize(dir);
  const server: Server = createServer((req, res) => {
    let path: string;
    try {
      path = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
    } catch {
      res.writeHead(400).end();
      return;
    }
    const wanted = join(root, normalize(path));
    const inside = wanted === root || wanted.startsWith(root + sep);
    const file =
      inside && existsSync(wanted) && statSync(wanted).isFile() ? wanted : join(root, "index.html");
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      ...(contentSecurityPolicy ? { "content-security-policy": contentSecurityPolicy } : {}),
    });
    const body = readFileSync(file);
    res.end(alter ? alter(path, body) : body);
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const bound = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${bound}`,
        port: bound,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
            server.closeAllConnections();
          }),
      });
    });
  });
}
