import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Address,
  Asset,
  Keypair,
  Networks,
  nativeToScVal,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import {
  type BalanceChange,
  balanceChangesOf,
  checkSimulatedBalances,
  describeBalanceCheck,
  reconcileBalances,
  type StateChangeLike,
} from "./balances.js";
import type { TransferFact } from "./reconcile.js";

const PASS = Networks.TESTNET;
const G = (): string => Keypair.random().publicKey();
const C = (): string => StrKey.encodeContract(Keypair.random().rawPublicKey());
const key = (g: string) => ({
  type: "publicKeyTypeEd25519",
  ed25519: { value: StrKey.decodeEd25519PublicKey(g) },
});
const entry = (data: unknown): xdr.LedgerEntry => ({ data }) as unknown as xdr.LedgerEntry;
const change = (
  before: xdr.LedgerEntry | null,
  after: xdr.LedgerEntry | null,
): StateChangeLike => ({
  type: "updated",
  before,
  after,
  key: {} as xdr.LedgerKey,
});
const account = (g: string, balance: bigint) =>
  entry({ type: "account", account: { accountId: key(g), balance } });

test("a classic account's balance entry is read as a change of the native token", () => {
  const a = G();
  const [c] = balanceChangesOf([change(account(a, 100n), account(a, 60n))], PASS);
  assert.equal(c?.holder, a);
  assert.equal(c?.token, Asset.native().contractId(PASS));
  assert.equal((c?.after ?? 0n) - (c?.before ?? 0n), -40n);
});

test("a trustline entry is read as a change of that asset's own contract", () => {
  const holder = G();
  const asset = new Asset("USD", G());
  const tl = (n: bigint) =>
    entry({
      type: "trustline",
      trustLine: { accountId: key(holder), asset: asset.toTrustLineXDRObject(), balance: n },
    });
  const [c] = balanceChangesOf([change(tl(5n), tl(9n))], PASS);
  assert.equal(c?.token, asset.contractId(PASS));
  assert.equal(c?.holder, holder);
  assert.equal((c?.after ?? 0n) - (c?.before ?? 0n), 4n);
});

test("a contract holder's Balance entry is read, and a new one counts from zero", () => {
  const token = C();
  const holder = C();
  const data = (n: bigint) =>
    entry({
      type: "contractData",
      contractData: {
        contract: new Address(token).toScAddress(),
        key: xdr.ScVal.scvVec([
          nativeToScVal("Balance", { type: "symbol" }),
          new Address(holder).toScVal(),
        ]),
        val: nativeToScVal(
          { amount: n, authorized: true, clawback: false },
          {
            type: {
              amount: ["symbol", "i128"],
              authorized: ["symbol", "bool"],
              clawback: ["symbol", "bool"],
            },
          },
        ),
      },
    });
  const [c] = balanceChangesOf([change(null, data(30n))], PASS);
  assert.equal(c?.token, token);
  assert.equal(c?.holder, holder);
  assert.equal(c?.before, 0n);
  assert.equal(c?.after, 30n);
});

const token = C();
const treasury = C();
const ana = G();
const ben = G();
const fact = (to: string, amount: bigint): TransferFact => ({ token, from: treasury, to, amount });
const moved = (holder: string, delta: bigint): BalanceChange => ({
  holder,
  token,
  before: 1000n,
  after: 1000n + delta,
});
const sac = new Set([token]);

test("balances that moved exactly as the decode says agree", () => {
  const r = reconcileBalances(
    [fact(ana, 10n), fact(ben, 5n)],
    [moved(treasury, -15n), moved(ana, 10n), moved(ben, 5n)],
    treasury,
    sac,
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.checked, [token]);
});

test("a payee who receives less, or a treasury that pays more, than the decode says is refused", () => {
  const short = reconcileBalances(
    [fact(ana, 10n)],
    [moved(treasury, -10n), moved(ana, 9n)],
    treasury,
    sac,
  );
  assert.equal(short.ok, false);
  assert.match(
    short.mismatches[0] ?? "",
    /changes the balance of .* by 9 base units, but the decode implies 10/,
  );
  const more = reconcileBalances(
    [fact(ana, 10n)],
    [moved(treasury, -11n), moved(ana, 10n)],
    treasury,
    sac,
  );
  assert.equal(more.ok, false);
  const nothing = reconcileBalances([fact(ana, 10n)], [], treasury, sac);
  assert.equal(nothing.mismatches.length, 2, "no change at all is a difference, not a pass");
});

test("two payments to one payee add up, and one that comes back to the treasury nets out", () => {
  const r = reconcileBalances(
    [fact(ana, 4n), fact(ana, 6n), fact(treasury, 3n)],
    [moved(treasury, -10n), moved(ana, 10n)],
    treasury,
    sac,
  );
  assert.equal(r.ok, true);
});

test("a token that is not a Stellar Asset Contract is checked by its events only, and is listed as such", () => {
  const r = reconcileBalances([fact(ana, 10n)], [], treasury, new Set());
  assert.equal(r.ok, true);
  assert.deepEqual(r.eventsOnly, [token]);
  assert.deepEqual(r.checked, []);
});

test("X10: a payment to the asset's issuer is not a mismatch: the issuer holds no balance of it", () => {
  const issuerG = G();
  const r = reconcileBalances(
    [fact(issuerG, 10n)],
    [moved(treasury, -10n)],
    treasury,
    sac,
    new Map([[token, issuerG]]),
  );
  assert.equal(r.ok, true, r.mismatches.join("|"));
  const without = reconcileBalances([fact(issuerG, 10n)], [moved(treasury, -10n)], treasury, sac);
  assert.equal(without.ok, false);
});

test("M6: the balance layer is described per token, and an RPC without state changes says so", async () => {
  assert.deepEqual(describeBalanceCheck({ checked: [token], eventsOnly: [] }), [
    `balance check: passed (token ${token})`,
  ]);
  assert.deepEqual(describeBalanceCheck({ checked: [], eventsOnly: [token] }), [
    `balance check: events only (token ${token}, not a Stellar Asset Contract)`,
  ]);
  assert.deepEqual(describeBalanceCheck({ checked: [], eventsOnly: [token], unavailable: true }), [
    "balance check: unavailable (the RPC gave no state changes)",
  ]);
  const none = await checkSimulatedBalances({} as never, PASS, {}, [fact(G(), 1n)], treasury);
  assert.equal(none.unavailable, true);
  assert.deepEqual(none.checked, []);
  assert.deepEqual(describeBalanceCheck(none), [
    "balance check: unavailable (the RPC gave no state changes)",
  ]);
});
