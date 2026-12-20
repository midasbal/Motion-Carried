import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { type HorizonEffect, movementsOfEffects } from "./effects.js";

const me = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();
const HASH = "d".repeat(64);

const poolTrade = (token: string): HorizonEffect => ({
  id: `0283830061897912321-${token.padStart(10, "0")}`,
  paging_token: `283830061897912321-${token}`,
  type: "liquidity_pool_trade",
  account: me,
  created_at: "2026-12-19T20:44:09Z",
  liquidity_pool: { id: "e6dd9ca352cedbbf5801d2bdd3d57fd2885dc0c909837b7b0ee1ba4eb83bc93f" },
  sold: { asset: "native", amount: "19.6174861" },
  bought: { asset: `LIBRE:${issuer}`, amount: "4.9222783" },
});

test("an offer of the account that crossed a liquidity pool moves what it sold and bought", () => {
  const out = movementsOfEffects([poolTrade("5")], me, HASH);
  assert.deepEqual(
    out.map((m) => [m.kind, m.asset, m.delta]),
    [
      ["trade", "native", -196174861n],
      ["trade", `LIBRE:${issuer}`, 49222783n],
    ],
  );
});

test("a path payment that went through a pool is counted by its own debit, not twice", () => {
  const debit: HorizonEffect = {
    id: "x",
    paging_token: "283830061897912321-3",
    type: "account_debited",
    account: me,
    created_at: "2026-12-19T20:44:09Z",
    amount: "19.6174861",
    asset_type: "native",
  };
  const out = movementsOfEffects([debit, poolTrade("5")], me, HASH);
  assert.deepEqual(
    out.map((m) => [m.kind, m.delta]),
    [["transfer", -196174861n]],
  );
});
