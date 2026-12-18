import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";

/**
 * Pool processes on a free local port, for the live checks that drive the pool. One helper for all
 * of them. By default a pool gets its own SQLite file and never the Postgres a script may have set
 * up; a script that wants the shared Postgres says so with `inheritDatabase`.
 */
const repo = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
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
  /** Keep DATABASE_URL, so the pool uses the Postgres the script started. */
  readonly inheritDatabase?: boolean;
}

export function startPool(dir: string, opts: StartOptions = {}): Promise<StartedPool> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      POOL_DB: opts.file ?? join(dir, "pool.sqlite"),
      POOL_PORT: String(opts.port ?? 0),
      // Lets a receiver on this machine be a webhook target. Never set on a hosted pool.
      POOL_ALLOW_LOOPBACK_WEBHOOKS: "1",
    };
    if (!opts.inheritDatabase) delete env.DATABASE_URL;
    const proc = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", join(repo, "packages", "pool", "dist", "cli.js")],
      { env, stdio: ["ignore", "pipe", "inherit"] },
    );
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
