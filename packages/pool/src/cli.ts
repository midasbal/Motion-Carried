import { networkByName } from "@motion-carried/core";
import { rpcBooks } from "./books.js";
import { rpcChain } from "./chain.js";
import { createPool } from "./handlers.js";
import { listen, stopListening } from "./http.js";
import { PostgresStore } from "./postgres.js";
import { SecretBox } from "./secret-box.js";
import { listOf, originsOf, remoteDatabase, setting, wholeNumber } from "./settings.js";
import { SqliteStore } from "./sqlite.js";
import { startupWarnings } from "./startup-warnings.js";
import type { PoolStore } from "./store.js";

/**
 * Start a pool. With no configuration it serves testnet on 127.0.0.1:8787 and keeps its data in
 * ./.motion-carried/pool.sqlite. Every setting comes from an environment variable; the README's
 * hosting section lists them all with what each one does.
 */
// After an exception nobody caught the pool's state is unknown: log it and stop, so the host
// restarts a clean process, instead of serving on from a half-finished one.
process.on("uncaughtException", (e) => {
  console.error("uncaught exception, stopping:", e instanceof Error ? e.message : String(e));
  setTimeout(() => process.exit(1), 100).unref();
});
process.on("unhandledRejection", (e) => {
  console.error("unhandled rejection, still serving:", e instanceof Error ? e.message : String(e));
});

/** How long after the start webhook rows are looked at once more, in seconds. */
const LATE_SEAL_SECONDS = 120;

/** The database may come up after the pool (a rolling deploy): try for a while before giving up. */
async function reachable(store: PoolStore): Promise<void> {
  let last: unknown;
  for (let i = 0; i < 15; i++) {
    try {
      await store.stats();
      return;
    } catch (e) {
      last = e;
      console.error(
        `the database is not ready yet (${e instanceof Error ? e.message : String(e)})`,
      );
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw last instanceof Error ? last : new Error("the database cannot be reached");
}

async function main(): Promise<void> {
  const env = process.env;
  const network = networkByName(env.POOL_NETWORK ?? "testnet");
  const log = (line: string): void => console.log(line);
  const storeOptions = {
    log,
    ...(env.POOL_SECRET_KEY ? { secretBox: new SecretBox(env.POOL_SECRET_KEY) } : {}),
  };
  const store: PoolStore = env.DATABASE_URL
    ? new PostgresStore(env.DATABASE_URL, setting(env, "POOL_DB_CONNECTIONS", 1, 5), storeOptions)
    : new SqliteStore(env.POOL_DB ?? ".motion-carried/pool.sqlite", storeOptions);
  const hosted = env.PORT !== undefined;
  const host = env.POOL_HOST ?? (hosted ? "0.0.0.0" : "127.0.0.1");
  const allowLoopbackWebhooks = env.POOL_ALLOW_LOOPBACK_WEBHOOKS === "1";
  if (
    allowLoopbackWebhooks &&
    (remoteDatabase(env.DATABASE_URL) ||
      hosted ||
      Object.keys(env).some((k) => k.startsWith("RAILWAY_")) ||
      !["127.0.0.1", "localhost", "::1"].includes(host))
  ) {
    throw new Error(
      "POOL_ALLOW_LOOPBACK_WEBHOOKS is for live checks on one machine and cannot be used on a hosted pool.",
    );
  }
  if (env.DATABASE_URL && !env.POOL_SECRET_KEY) {
    throw new Error(
      "POOL_SECRET_KEY must be set when the pool keeps its data in Postgres: it seals the webhook addresses and secrets the database holds (a pool on SQLite for one machine does not need it).",
    );
  }
  await reachable(store);
  for (const warning of startupWarnings(env)) console.warn(`warning: ${warning}`);
  if (network.name === "mainnet") {
    console.log(
      "This pool is on the main network: it serves classic treasuries only (smart treasury contracts are known on the test network alone).",
    );
  }
  if (!env.POOL_SECRET_KEY) {
    console.log(
      "POOL_SECRET_KEY is not set: webhook URLs and signing secrets are stored as they are given.",
    );
  }
  const pool = createPool({
    store,
    chain: rpcChain({
      network,
      ...(env.POOL_SOURCE ? { source: env.POOL_SOURCE } : {}),
      ...(env.POOL_RPC_URL_2 ? { secondRpcUrl: env.POOL_RPC_URL_2 } : {}),
    }),
    books: rpcBooks({
      network,
      ...(env.POOL_RPC_URL ? { rpcUrl: env.POOL_RPC_URL } : {}),
      ...(env.POOL_RPC_URL_2 ? { rpcUrl2: env.POOL_RPC_URL_2 } : {}),
      ...(env.POOL_HORIZON_URL ? { horizonUrl: env.POOL_HORIZON_URL } : {}),
      ...(env.POOL_VERIFIED_TOKENS
        ? { verifiedTokens: listOf(env.POOL_VERIFIED_TOKENS) ?? [] }
        : {}),
    }),
    ...(env.POOL_REGISTRANT_SALT ? { registrantSalt: env.POOL_REGISTRANT_SALT } : {}),
    ...(env.RAILWAY_GIT_COMMIT_SHA ? { build: env.RAILWAY_GIT_COMMIT_SHA } : {}),
    ...(env.POOL_RETENTION_DAYS
      ? { retentionSeconds: setting(env, "POOL_RETENTION_DAYS", 1, 30) * 86400 }
      : {}),
    ...(env.POOL_IDLE_BOOK_DAYS
      ? { idleBookSeconds: setting(env, "POOL_IDLE_BOOK_DAYS", 1, 30) * 86400 }
      : {}),
    limits: {
      ...(env.POOL_MAX_TREASURIES
        ? { maxTreasuries: wholeNumber("POOL_MAX_TREASURIES", env.POOL_MAX_TREASURIES, 1) }
        : {}),
      ...(env.POOL_MAX_DATABASE_MB
        ? {
            maxDatabaseBytes:
              wholeNumber("POOL_MAX_DATABASE_MB", env.POOL_MAX_DATABASE_MB, 16) * 1024 * 1024,
          }
        : {}),
      ...(env.POOL_MAX_PRIVATE_TREASURIES
        ? {
            privateTreasuries: wholeNumber(
              "POOL_MAX_PRIVATE_TREASURIES",
              env.POOL_MAX_PRIVATE_TREASURIES,
              1,
            ),
          }
        : {}),
    },
    trustedProxyHops: setting(env, "POOL_TRUSTED_HOPS", 0, 0),
    ...(env.POOL_CLIENT_IP_HEADER ? { clientIpHeader: env.POOL_CLIENT_IP_HEADER } : {}),
    ...(env.POOL_ALLOWED_ORIGINS
      ? { allowedOrigins: originsOf(env.POOL_ALLOWED_ORIGINS) ?? [] }
      : {}),
    debugHeaders: env.POOL_DEBUG_HEADERS === "1",
    allowLoopbackWebhooks,
    ...(env.POOL_LINK_TEMPLATE ? { linkTemplate: env.POOL_LINK_TEMPLATE } : {}),
    ...(env.POOL_PUBLIC_URL ? { publicUrl: env.POOL_PUBLIC_URL } : {}),
  });
  const { url, server } = await listen(pool, {
    port: setting(env, env.POOL_PORT === undefined ? "PORT" : "POOL_PORT", 0, 8787),
    host,
  });
  // One timer: deliveries every 10 seconds (retries come due on it), the chain sweep every minute.
  let ticks = 0;
  const timer = setInterval(() => {
    pool
      .deliver()
      .catch((e: unknown) =>
        console.error("delivery failed:", e instanceof Error ? e.message : String(e)),
      );
    pool
      .index()
      .catch((e: unknown) =>
        console.error("indexing failed:", e instanceof Error ? e.message : String(e)),
      );
    ticks += 1;
    if (ticks % 6 !== 0) return;
    pool
      .sweep()
      .catch((e: unknown) =>
        console.error("sweep failed:", e instanceof Error ? e.message : String(e)),
      );
  }, 10_000);
  // A build running beside this one during a deploy can still write a webhook row in an older form
  // for a short while, so the rows are looked at once more a little after the start (one timer).
  setTimeout(() => {
    store
      .sealWebhooks()
      .catch((e: unknown) =>
        console.error("sealing webhooks failed:", e instanceof Error ? e.message : String(e)),
      );
  }, LATE_SEAL_SECONDS * 1000).unref();
  console.log(
    `Pool for ${network.name} listening on ${url} (store: ${store.kind}). Health: ${url}/v1/health`,
  );
  const stop = (): void => {
    clearInterval(timer);
    stopListening(server).finally(() => {
      store.close().finally(() => process.exit(0));
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
