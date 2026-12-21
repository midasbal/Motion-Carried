import {
  type ChainRecording,
  type JsonGet,
  type JsonRpc,
  replayHorizon,
} from "@motion-carried/core";
import { loadFixture } from "@motion-carried/core/fixtures";
import type { PoolBooks } from "../books.js";
import { createPool } from "../handlers.js";
import { SqliteStore } from "../sqlite.js";
import { makeWorld, T0 } from "./fixtures.js";

export const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
export const idOf = (label: string): string => {
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === label);
  if (!hit) throw new Error(`no ${label}`);
  return hit[0];
};

export function booksPool(
  limits = {},
  inspect?: PoolBooks["inspect"],
  rpc?: JsonRpc,
  horizon: JsonGet = replayHorizon(rec),
) {
  const world = makeWorld();
  const clock = { t: T0 };
  const books: PoolBooks = {
    env: {
      network: world.chain.network,
      horizon,
      ...(rpc ? { rpc } : {}),
      now: () => clock.t,
    },
    inspect:
      inspect ??
      (async (a) => (rec.accounts[a] ? { ok: true } : { ok: false, message: "no such account" })),
  };
  const store = new SqliteStore(":memory:");
  const pool = createPool({
    store,
    chain: world.chain,
    books,
    now: () => clock.t,
    limits,
    autoDeliver: false,
    newTreasuryPausesMs: [0, 0],
  });
  return { pool, store, clock, world, books };
}
