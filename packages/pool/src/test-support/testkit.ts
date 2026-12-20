import { signAction } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { createPool, type Pool, type RuntimeLimits } from "../handlers.js";
import { SqliteStore } from "../sqlite.js";
import { type Loose, makeWorld, T0, type World } from "./fixtures.js";

export interface Answer {
  status: number;
  json: Loose;
  headers: Headers;
}

export async function call(
  pool: Pool,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await pool.handle(
    new Request(`http://pool.test${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
    { ip: "10.0.0.1" },
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined, headers: res.headers };
}

export function setup(
  limits: Partial<RuntimeLimits> = {},
  clock = { t: T0 },
): { world: World; pool: Pool; store: SqliteStore; clock: { t: number } } {
  const world = makeWorld();
  const store = new SqliteStore(":memory:");
  const pool = createPool({ store, chain: world.chain, now: () => clock.t, limits });
  return { world, pool, store, clock };
}

/** The body fields of a cancel or withdraw request: a G key's proof over the message made at `at`, and `at` itself. */
export function signed(
  kind: "cancel" | "withdraw",
  target: { id: string; network: "testnet" | "mainnet"; treasury: string },
  key: Keypair,
  at: number = T0,
): { proof: ReturnType<typeof signAction>; at: number } {
  return { proof: signAction(kind, { ...target, at }, key), at };
}
