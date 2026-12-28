import "./node-guard.js";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { freePort, serveApp } from "./live/browser.js";
import { repoPath } from "./live/repo.js";
import { buildWebApp } from "./live/web-app.js";
import { contentSecurityPolicy, webOrigins } from "./web-config.js";

/**
 * `npm run app`: the whole product on this machine with one command. A pool on 127.0.0.1 with its
 * own SQLite file, the web app built for it and served the way the hosted site is (the same
 * Content-Security-Policy), on the test network. No key, no secret and no setting is needed.
 * Ctrl+C stops both. The pool's data stays in .motion-carried/app between runs.
 */
const PREFERRED_WEB_PORT = 4173;
const dir = repoPath(".motion-carried", "app");
mkdirSync(dir, { recursive: true });

/** The port wanted when nothing is on it, or a free one. */
function portOrFree(wanted: number): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => void freePort().then(resolve));
    probe.listen(wanted, "127.0.0.1", () => probe.close(() => resolve(wanted)));
  });
}

const webPort = await portOrFree(PREFERRED_WEB_PORT);
// A passkey belongs to a host name, and an address of numbers is not one, so the app is opened as localhost.
const origin = `http://localhost:${webPort}`;

const env: NodeJS.ProcessEnv = {
  ...process.env,
  POOL_DB: `${dir}/pool.sqlite`,
  POOL_PORT: "0",
  POOL_HOST: "127.0.0.1",
  POOL_ALLOWED_ORIGINS: origin,
};
for (const name of Object.keys(env)) {
  if (
    /^(POOL_|RAILWAY_)/.test(name) &&
    !["POOL_DB", "POOL_PORT", "POOL_HOST", "POOL_ALLOWED_ORIGINS"].includes(name)
  )
    delete env[name];
}
delete env.DATABASE_URL;
delete env.PORT;

let pool: ChildProcess | undefined;
let stopping = false;
const stop = (code: number): void => {
  if (stopping) return;
  stopping = true;
  if (pool && pool.exitCode === null) pool.kill("SIGTERM");
  setTimeout(() => process.exit(code), 400).unref();
};
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

console.log("Starting the pool...");
const poolUrl = await new Promise<string>((resolve, reject) => {
  pool = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", repoPath("packages", "pool", "dist", "cli.js")],
    {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  let out = "";
  const giveUp = setTimeout(
    () => reject(new Error("the pool did not start in 20 seconds")),
    20_000,
  );
  pool.stdout?.on("data", (d: Buffer) => {
    out += d.toString();
    const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
    if (m?.[1]) {
      clearTimeout(giveUp);
      resolve(m[1]);
    }
  });
  pool.once("exit", (code) => {
    clearTimeout(giveUp);
    reject(new Error(`the pool exited (${code})`));
  });
});
pool?.once("exit", (code) => {
  if (!stopping) {
    console.error(`The pool stopped (${code}), so the app stops too.`);
    stop(1);
  }
});

console.log("Building the web app (about half a minute)...");
const webEnv: NodeJS.ProcessEnv = {
  ...process.env,
  VITE_POOL_URL: poolUrl,
  VITE_NETWORK: "testnet",
  VITE_LAB: "off",
  VITE_PASSKEY_ORIGINS: origin,
};
let app: Awaited<ReturnType<typeof serveApp>>;
try {
  await buildWebApp(`${dir}/web`, webEnv);
  app = await serveApp(`${dir}/web`, contentSecurityPolicy(webOrigins(webEnv)), webPort);
} catch (e) {
  // The pool was started for this app and is stopped with it: a failed build leaves nothing running.
  console.error(
    `The web app could not be built or served: ${e instanceof Error ? e.message : String(e)}\nThe pool started for it has been stopped.`,
  );
  stop(1);
  await new Promise<void>(() => {});
  throw e;
}

console.log(`
Motion Carried is running on the test network.

  Open  ${origin}
  Pool  ${poolUrl}/v1/health

Both listen on this machine only. Press Ctrl+C to stop them.`);
void app;
