import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Json } from "./carried-driver.js";
import { poolMain } from "./repo.js";

/**
 * Pool processes on a free local port, for the live checks that drive the pool. One helper for all
 * of them. By default a pool gets its own SQLite file and never a Postgres from the environment; a
 * script that runs its own Postgres engine hands the pool its address with `database`.
 */
export const children: ChildProcess[] = [];

export interface StartedPool {
  readonly proc: ChildProcess;
  readonly url: string;
  readonly port: number;
}

export interface StartOptions {
  /** The SQLite file; the default is pool.sqlite inside the directory given. */
  readonly file?: string;
  /** Fixed port, to restart a pool where it was; default is a free one. */
  readonly port?: number;
  /** A Postgres the script started: the pool uses it instead of a SQLite file. */
  readonly database?: { readonly url: string; readonly connections: number };
  /** More settings for the pool process (POOL_ALLOWED_ORIGINS for a web app on a known address). */
  readonly env?: NodeJS.ProcessEnv;
  /** Pass on none of the pool settings of this process's environment, only what is set here. */
  readonly bare?: boolean;
}

export function startPool(dir: string, opts: StartOptions = {}): Promise<StartedPool> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      POOL_DB: opts.file ?? join(dir, "pool.sqlite"),
      POOL_PORT: String(opts.port ?? 0),
      // Lets a receiver on this machine be a webhook target. Never set on a hosted pool.
      POOL_ALLOW_LOOPBACK_WEBHOOKS: "1",
      ...opts.env,
    };
    if (opts.bare) {
      const mine = new Set(["POOL_DB", "POOL_PORT", "POOL_ALLOW_LOOPBACK_WEBHOOKS"]);
      for (const k of Object.keys(env))
        if (/^(POOL_|RAILWAY_)|^PORT$/.test(k) && !mine.has(k) && !opts.env?.[k]) delete env[k];
    }
    delete env.DATABASE_URL;
    if (opts.database) {
      env.DATABASE_URL = opts.database.url;
      // The pool refuses Postgres without a key that seals webhook values; this one is for a throwaway database.
      env.POOL_SECRET_KEY ??= "ab".repeat(32);
      env.POOL_DB_CONNECTIONS = String(opts.database.connections);
    }
    const proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", poolMain], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(proc);
    let out = "";
    const giveUp = setTimeout(() => reject(new Error("the pool did not start")), 15_000);
    proc.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      const m = /listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(out);
      if (m) {
        clearTimeout(giveUp);
        resolve({ proc, url: m[1] as string, port: Number(m[2]) });
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(giveUp);
      reject(new Error(`the pool exited early (${code})`));
    });
  });
}

/**
 * Ask the pool for the treasury's statement: this also brings its books up to the chain, which a
 * read of the books alone does not. A treasury with private reads needs its read token here too.
 */
export async function settleBooks(
  poolUrl: string,
  treasury: string,
  readToken?: string,
): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await fetch(`${poolUrl}/v1/treasuries/${treasury}/statement`, {
      ...(readToken ? { headers: { authorization: `Bearer ${readToken}` } } : {}),
      signal: AbortSignal.timeout(60_000),
    });
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/** What a lying pool changes in the answer for one proposal, to the shape the real pool serves it in. */
export type Forgery = (answer: Json) => void;

export interface LyingPool {
  readonly url: string;
  /** Run `fn` while the pool lies in the named way, and never after. */
  lying<T>(lie: string, fn: () => Promise<T>): Promise<T>;
  close(): void;
}

/**
 * A pool that lies: a proxy between a signer's process and the real pool that passes everything
 * through and, while a lie is on, rewrites the answer for one proposal with the named forgery. It
 * is an adversary the signer's client must catch, not a stand-in for the pool. A failure inside the
 * proxy is answered 502, so a stray error never takes the whole run down.
 */
export async function startLyingPool(
  poolUrl: string,
  forgeries: Readonly<Record<string, Forgery>>,
  /** `cors`: answer a browser page that reads through the proxy (any origin may read it; for a local run only). */
  options: { readonly cors?: boolean } = {},
): Promise<LyingPool> {
  let lie = "off";
  const open: Record<string, string> = options.cors ? { "access-control-allow-origin": "*" } : {};
  const answer = async (req: IncomingMessage, res: ServerResponse, body: Buffer): Promise<void> => {
    if (options.cors && req.method === "OPTIONS") {
      res.writeHead(204, {
        ...open,
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers": String(
          req.headers["access-control-request-headers"] ?? "*",
        ),
        "access-control-max-age": "60",
      });
      res.end();
      return;
    }
    const target = await fetch(`${poolUrl}${req.url}`, {
      method: req.method ?? "GET",
      headers: {
        accept: "application/json",
        // A read token passes through, so a private treasury can be read through the proxy too.
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
      },
      ...(req.method === "POST" ? { body } : {}),
    });
    let out = await target.text();
    const forge = forgeries[lie];
    if (forge && req.method === "GET" && /^\/v1\/proposals\/[0-9a-f]{64}$/.test(req.url ?? "")) {
      const parsed = JSON.parse(out) as Json;
      forge(parsed);
      out = JSON.stringify(parsed);
    }
    res.writeHead(target.status, { "content-type": "application/json", ...open });
    res.end(out);
  };
  const server: Server = createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (d: Buffer) => body.push(d));
    req.on("end", () => {
      answer(req, res, Buffer.concat(body)).catch((e: unknown) => {
        if (res.headersSent) return res.destroy();
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "proxy_failed", message: e instanceof Error ? e.message : String(e) },
          }),
        );
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    async lying(name, fn) {
      lie = name;
      try {
        return await fn();
      } finally {
        lie = "off";
      }
    },
    close: () => {
      server.close();
    },
  };
}

/** Stop one pool and wait until it has gone. */
export const stopPool = (s: { proc: ChildProcess }): Promise<void> =>
  new Promise((resolve) => {
    if (s.proc.exitCode !== null || s.proc.signalCode !== null) return resolve();
    s.proc.once("exit", () => resolve());
    s.proc.kill("SIGTERM");
  });

export const stopPools = (): void => {
  for (const ch of children) if (ch.exitCode === null && ch.signalCode === null) ch.kill("SIGTERM");
};

// A script that crashes or is interrupted must not leave its pools running.
process.on("exit", stopPools);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    stopPools();
    process.exit(130);
  });
}
