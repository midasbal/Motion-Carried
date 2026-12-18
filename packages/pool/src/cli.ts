import { networkByName } from "@motion-carried/core";
import { rpcBooks } from "./books.js";
import { rpcChain } from "./chain.js";
import { createPool } from "./handlers.js";
import { listen } from "./http.js";
import { PostgresStore } from "./postgres.js";
import { SqliteStore } from "./sqlite.js";
import type { PoolStore } from "./store.js";

/**
 * Start a pool. With no configuration it serves testnet on 127.0.0.1:8787 and keeps its data in
 * ./.motion-carried/pool.sqlite. Variables: DATABASE_URL (Postgres), POOL_DB (SQLite file),
 * POOL_NETWORK, PORT or POOL_PORT, POOL_HOST, POOL_TRUSTED_HOPS (how many reverse proxies stand in
 * front of the pool; 0 or unset when it is reached directly), POOL_CLIENT_IP_HEADER (a header the
 * edge sets to the one client address, such as x-real-ip), POOL_ALLOWED_ORIGINS (comma separated
 * origins that may write from a browser; default the web app and local dev ports) and
 * POOL_DEBUG_HEADERS=1 (show the forwarding headers received in /v1/health, to check a proxy setup),
 * POOL_LINK_TEMPLATE (where a message may link to a proposal, with {id} and {treasury}; empty by
 * default), POOL_PUBLIC_URL (the pool's own address, for the feed's self link) and
 * POOL_RPC_URL and POOL_HORIZON_URL (where the books read from), POOL_RPC_URL_2 (a second RPC to compare
 * with; a different operator's testnet RPC by default, none on mainnet), POOL_MAX_TREASURIES (how many
 * treasuries the pool keeps books for, default 500), POOL_REGISTRANT_SALT (keys the hash of the address a
 * book was registered from; random per process when unset), POOL_VERIFIED_TOKENS (comma separated token
 * contract ids, besides Stellar Asset Contracts, whose balances the books prove) and POOL_ALLOW_LOOPBACK_WEBHOOKS=1 (live checks only: lets a webhook point at a receiver on this
 * machine; the pool refuses to start with it on a hosted setup).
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

/** A setting that must be a whole number of at least `min`; a typo stops the start instead of removing a cap. */
function wholeNumber(name: string, value: string, min: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name} must be a whole number of at least ${min} (it is "${value}").`);
  }
  return n;
}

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
  const store: PoolStore = env.DATABASE_URL
    ? new PostgresStore(env.DATABASE_URL, Number(env.POOL_DB_CONNECTIONS ?? 0) || 5)
    : new SqliteStore(env.POOL_DB ?? ".motion-carried/pool.sqlite");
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
  await reachable(store);
  const pool = createPool({
    store,
    chain: rpcChain({ network, ...(env.POOL_SOURCE ? { source: env.POOL_SOURCE } : {}) }),
    books: rpcBooks({
      network,
      ...(env.POOL_RPC_URL ? { rpcUrl: env.POOL_RPC_URL } : {}),
      ...(env.POOL_RPC_URL_2 ? { rpcUrl2: env.POOL_RPC_URL_2 } : {}),
      ...(env.POOL_HORIZON_URL ? { horizonUrl: env.POOL_HORIZON_URL } : {}),
      ...(env.POOL_VERIFIED_TOKENS
        ? {
            verifiedTokens: env.POOL_VERIFIED_TOKENS.split(",")
              .map((x) => x.trim())
              .filter((x) => x.length > 0),
          }
        : {}),
    }),
    ...(env.POOL_REGISTRANT_SALT ? { registrantSalt: env.POOL_REGISTRANT_SALT } : {}),
    limits: {
      ...(env.POOL_MAX_TREASURIES
        ? { maxTreasuries: wholeNumber("POOL_MAX_TREASURIES", env.POOL_MAX_TREASURIES, 1) }
        : {}),
    },
    trustedProxyHops: Number(env.POOL_TRUSTED_HOPS ?? 0) || 0,
    ...(env.POOL_CLIENT_IP_HEADER ? { clientIpHeader: env.POOL_CLIENT_IP_HEADER } : {}),
    ...(env.POOL_ALLOWED_ORIGINS
      ? {
          allowedOrigins: env.POOL_ALLOWED_ORIGINS.split(",")
            .map((x) => x.trim())
            .filter((x) => x.length > 0),
        }
      : {}),
    debugHeaders: env.POOL_DEBUG_HEADERS === "1",
    allowLoopbackWebhooks,
    ...(env.POOL_LINK_TEMPLATE ? { linkTemplate: env.POOL_LINK_TEMPLATE } : {}),
    ...(env.POOL_PUBLIC_URL ? { publicUrl: env.POOL_PUBLIC_URL } : {}),
  });
  const { url, server } = await listen(pool, {
    port: Number(env.POOL_PORT ?? env.PORT ?? 8787),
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
  console.log(
    `Pool for ${network.name} listening on ${url} (store: ${store.kind}). Health: ${url}/v1/health`,
  );
  const stop = (): void => {
    clearInterval(timer);
    server.close(() => {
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

/** A database that is not on this machine means a hosted setup; a loopback one is a local check. */
function remoteDatabase(url: string | undefined): boolean {
  if (url === undefined) return false;
  try {
    return !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return true;
  }
}
