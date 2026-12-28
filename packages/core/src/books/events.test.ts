import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Asset, Keypair, Networks, nativeToScVal } from "@stellar/stellar-sdk";
import { movementsOfEvent } from "./events.js";

const PASS = Networks.TESTNET;
const treasury = Address.contract(Buffer.alloc(32, 3)).toString();
const admin = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();
const usd = new Asset("USD", issuer);
const sac = usd.contractId(PASS);

const addr = (a: string): string => new Address(a).toScVal().toXDR("base64");
const text = (t: string): string => nativeToScVal(t, { type: "string" }).toXDR("base64");
const event = (
  name: string,
  topics: string[],
  amount: bigint,
  contractId = sac,
  id = "0000000000000000001-0000000001",
) => ({
  ledger: 700,
  ledgerClosedAt: "2026-12-19T10:00:00Z",
  contractId,
  id,
  txHash: "c".repeat(64),
  topic: [nativeToScVal(name, { type: "symbol" }).toXDR("base64"), ...topics],
  value: nativeToScVal(amount, { type: "i128" }).toXDR("base64"),
});
const summary = (ms: ReturnType<typeof movementsOfEvent>) =>
  ms.map((m) => [m.kind, m.asset, m.delta]);

test("a mint and a clawback in the older shape, with the admin before the account, name the right asset", () => {
  const asset = `USD:${issuer}`;
  const mint = movementsOfEvent(
    event("mint", [addr(admin), addr(treasury), text(asset)], 500n),
    treasury,
    PASS,
  );
  assert.deepEqual(summary(mint), [["mint", asset, 500n]]);
  const claw = movementsOfEvent(
    event("clawback", [addr(admin), addr(treasury), text(asset)], 200n),
    treasury,
    PASS,
  );
  assert.deepEqual(summary(claw), [["clawback", asset, -200n]]);
  // The current shape, with no admin, reads the same.
  const current = movementsOfEvent(
    event("mint", [addr(treasury), text(asset)], 7n),
    treasury,
    PASS,
  );
  assert.deepEqual(summary(current), [["mint", asset, 7n]]);
});

test("a mint to somebody else, or from a contract that is not the asset's own, is not the treasury's asset", () => {
  const asset = `USD:${issuer}`;
  assert.deepEqual(
    movementsOfEvent(event("mint", [addr(admin), addr(admin), text(asset)], 5n), treasury, PASS),
    [],
  );
  const fake = Address.contract(Buffer.alloc(32, 8)).toString();
  const faked = movementsOfEvent(
    event("mint", [addr(admin), addr(treasury), text(asset)], 5n, fake),
    treasury,
    PASS,
  );
  assert.deepEqual(summary(faked), [["mint", `contract:${fake}`, 5n]]);
});

test("a plain token's mint with no asset topic is kept under that token contract", () => {
  const token = Address.contract(Buffer.alloc(32, 9)).toString();
  const mint = movementsOfEvent(
    event("mint", [addr(admin), addr(treasury)], 11n, token),
    treasury,
    PASS,
  );
  assert.deepEqual(summary(mint), [["mint", `contract:${token}`, 11n]]);
});

test("a transfer names its other side, and a fee of the native contract is the treasury's own cost", () => {
  const native = Asset.native().contractId(PASS);
  const got = movementsOfEvent(
    event("transfer", [addr(admin), addr(treasury), text("native")], 40n, native),
    treasury,
    PASS,
  );
  assert.deepEqual(summary(got), [["transfer", "native", 40n]]);
  assert.equal(got[0]?.counterparty, admin);
  const fee = movementsOfEvent(event("fee", [addr(treasury)], 100n, native), treasury, PASS);
  assert.deepEqual(summary(fee), [["fee", "native", -100n]]);
});

test("an outgoing transfer to a muxed address keeps the id it was sent to, so two ids stay two payees", () => {
  const payee = Keypair.random().publicKey();
  const withId = (id: bigint, n: string) => {
    const e = event("transfer", [addr(treasury), addr(payee)], 0n, sac, n);
    return {
      ...e,
      value: nativeToScVal(
        { amount: 5n, to_muxed_id: id },
        { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } },
      ).toXDR("base64"),
    };
  };
  const a = movementsOfEvent(withId(7n, "0000000000000000001-0000000001"), treasury, PASS);
  const b = movementsOfEvent(withId(9n, "0000000000000000001-0000000002"), treasury, PASS);
  assert.deepEqual(
    [a[0]?.delta, a[0]?.counterparty, a[0]?.muxedId],
    [-5n, payee, "7"],
    "the outgoing payment names the id",
  );
  assert.equal(b[0]?.muxedId, "9");
  // An incoming transfer to the treasury keeps its id as before.
  const incoming = event("transfer", [addr(payee), addr(treasury)], 0n, sac);
  const inbound = movementsOfEvent(
    {
      ...incoming,
      value: nativeToScVal(
        { amount: 5n, to_muxed_id: 3n },
        { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } },
      ).toXDR("base64"),
    },
    treasury,
    PASS,
  );
  assert.equal(inbound[0]?.muxedId, "3");
});
