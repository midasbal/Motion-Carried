import postgres from "postgres";

/**
 * A real Postgres for tests. By default the Postgres engine compiled to WebAssembly (PGlite) is
 * started in this process behind a TCP socket, so the same `postgres` driver the pool uses in
 * production connects to it: no system install, nothing to configure. `POOL_TEST_DATABASE_URL` may
 * point the tests at an external scratch database instead; every table in its public schema is
 * dropped between cases, so it must never be a database a pool uses.
 */
export interface TestPostgres {
  readonly url: string;
  readonly external: boolean;
  /** Drop every table, so the next case starts on an empty database. */
  reset(): Promise<void>;
  stop(): Promise<void>;
}

export async function startTestPostgres(): Promise<TestPostgres> {
  const external = process.env.POOL_TEST_DATABASE_URL;
  let url: string;
  let stop: () => Promise<void> = async () => {};
  if (external) {
    const name = new URL(external).pathname.replace(/^\//, "");
    if (name === "railway" || name === "") {
      throw new Error(
        "Refusing to run the store tests on a database named railway or on no database.",
      );
    }
    url = external;
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
    const db = await PGlite.create();
    const server = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1" });
    await server.start();
    url = `postgres://postgres:postgres@${server.getServerConn()}/postgres`;
    stop = async () => {
      await server.stop();
      await db.close();
    };
  }
  const reset = async (): Promise<void> => {
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
      // Every table the pool made, found from the database itself, so a table added to the schema
      // later (the books tables, say) is reset without anyone editing a list here.
      const tables = await sql<{ tablename: string }[]>`
        select tablename from pg_tables where schemaname = 'public'`;
      for (const t of tables) await sql.unsafe(`drop table if exists "${t.tablename}" cascade`);
    } finally {
      await sql.end({ timeout: 5 });
    }
  };
  await reset();
  return { url, external: external !== undefined, reset, stop };
}
