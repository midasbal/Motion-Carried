import { networkByName } from "@motion-carried/core";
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
 * POOL_DEBUG_HEADERS=1 (show the forwarding headers received in /v1/health, to check a proxy setup).
 */
process.on("uncaughtException", (e) => {
  console.error("uncaught exception, still serving:", e instanceof Error ? e.message : String(e));
});
process.on("unhandledRejection", (e) => {
  console.error("unhandled rejection, still serving:", e instanceof Error ? e.message : String(e));
});

async function main(): Promise<void> {
  const env = process.env;
  const network = networkByName(env.POOL_NETWORK ?? "testnet");
  const store: PoolStore = env.DATABASE_URL
    ? new PostgresStore(env.DATABASE_URL)
    : new SqliteStore(env.POOL_DB ?? ".motion-carried/pool.sqlite");
  const pool = createPool({
    store,
    chain: rpcChain({ network, ...(env.POOL_SOURCE ? { source: env.POOL_SOURCE } : {}) }),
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
  });
  const hosted = env.PORT !== undefined;
  const { url, server } = await listen(pool, {
    port: Number(env.POOL_PORT ?? env.PORT ?? 8787),
    host: env.POOL_HOST ?? (hosted ? "0.0.0.0" : "127.0.0.1"),
  });
  const timer = setInterval(() => {
    pool
      .sweep()
      .catch((e: unknown) =>
        console.error("sweep failed:", e instanceof Error ? e.message : String(e)),
      );
  }, 60_000);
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
