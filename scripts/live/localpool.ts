import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";

/** A pool process on a free local port with its own SQLite file, for the live checks that drive `carried`. */
const repo = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
export const children: ChildProcess[] = [];

export function startPool(dir: string): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      POOL_DB: join(dir, "pool.sqlite"),
      POOL_PORT: "0",
      POOL_ALLOW_LOOPBACK_WEBHOOKS: "1",
    };
    delete env.DATABASE_URL;
    const proc = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", join(repo, "packages", "pool", "dist", "cli.js")],
      { env, stdio: ["ignore", "pipe", "inherit"] },
    );
    children.push(proc);
    let out = "";
    proc.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) resolve({ proc, url: m[1] as string });
    });
    proc.once("exit", (code) => reject(new Error(`the pool exited early (${code})`)));
    setTimeout(() => reject(new Error("the pool did not start")), 15_000);
  });
}

export const stopPools = (): void => {
  for (const ch of children) ch.kill("SIGTERM");
};
