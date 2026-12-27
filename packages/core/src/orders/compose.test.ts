import assert from "node:assert/strict";
import { test } from "node:test";
import { type rpc, StrKey } from "@stellar/stellar-sdk";
import type { RuleView } from "../accounts/rules.js";
import { TESTNET } from "../network.js";
import { InputRefused } from "../refused.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import {
  composeOrderCancel,
  composeOrderCreate,
  type OrderReads,
  orderPolicyOf,
} from "./compose.js";
import { STANDING_ORDER_WASM_HASH } from "./pin.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));
const POLICY = StrKey.encodeContract(raw(7));
const reads = (over: Partial<OrderReads> = {}): OrderReads => ({
  policiesReadable: async () => undefined,
  decimalsOf: async () => 7,
  policyOf: async () => POLICY,
  ...over,
});
const run = { rules: [] as RuleView[], state: { ledger: 1_000, closeTime: 1_800_000_000 } };
const parse = (t: string, d: number): bigint => BigInt(Math.round(Number(t) * 10 ** d));
const input = {
  token: "native",
  to: PAYEE,
  amount: "1500",
  every: "30d",
  payments: 12,
  first: "2027-01-03T09:00",
};
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof InputRefused, String(e));
    return e.message;
  }
  return assert.fail("expected a refusal");
};

test("an order is composed from what a person typed: one add-order operation with the exact terms", async () => {
  const [op, ...rest] = await composeOrderCreate(reads(), run, input, parse);
  assert.equal(rest.length, 0);
  assert.equal(op?.kind, "add-order");
  if (op?.kind !== "add-order") return;
  assert.equal(op.token, C.nativeAsset);
  assert.equal(op.policy, POLICY);
  assert.equal(op.name, "order-GCAQJCAQ".slice(0, 6) + PAYEE.slice(0, 4) + PAYEE.slice(-4));
  assert.deepEqual(op.terms, {
    payee: PAYEE,
    amount: 15_000_000_000n,
    periodSeconds: 2_592_000n,
    payments: 12,
    firstDue: 1_798_966_800n,
  });
  assert.equal(op.validUntil, null);
});

test("a first time counted from now says which date it was, once, before the policy is read", async () => {
  const told: string[] = [];
  const seen: string[] = [];
  await composeOrderCreate(
    reads({
      policyOf: async () => {
        seen.push(told.length === 1 ? "told first" : "not told");
        return POLICY;
      },
    }),
    run,
    { ...input, first: undefined, firstIn: "7d" },
    parse,
    (note) => told.push(note),
  );
  assert.equal(told.length, 1);
  assert.match(told[0] ?? "", /counted from the network's clock now/);
  assert.deepEqual(seen, ["told first"]);
});

test("every refusal is the sentence the command line says, in the order it checks", async () => {
  assert.match(
    await refusal(composeOrderCreate(reads(), run, { ...input, to: " " }, parse)),
    /Name the payee/,
  );
  assert.match(
    await refusal(composeOrderCreate(reads(), run, { ...input, token: "x" }, parse)),
    /is not a token/,
  );
  assert.match(
    await refusal(composeOrderCreate(reads(), run, { ...input, first: undefined }, parse)),
    /exactly one of --first DATE and --first-in TIME/,
  );
  assert.match(
    await refusal(
      composeOrderCreate(reads({ decimalsOf: async () => undefined }), run, input, parse),
    ),
    /did not report its decimals/,
  );
  assert.match(
    await refusal(composeOrderCreate(reads(), { ...run, state: { ledger: 1 } }, input, parse)),
    /clock was not read/,
  );
  assert.match(
    await refusal(composeOrderCreate(reads(), run, { ...input, every: "30 days" }, parse)),
    /not a length of time/,
  );
});

test("cancelling names a standing order's rule only", () => {
  assert.match(
    (() => {
      try {
        composeOrderCancel([], "3");
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    })(),
    /no rule 3/,
  );
  assert.match(
    (() => {
      try {
        composeOrderCancel([], undefined);
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    })(),
    /Name the order's rule/,
  );
  assert.ok(STANDING_ORDER_WASM_HASH.length === 64);
});

test("a policy the network cannot read is not built on, and the sentence says how an archived one is restored", async () => {
  // A node that holds no entry for the address: an archived contract reads exactly like this.
  const server = {
    getLedgerEntries: async () => ({ entries: [], latestLedger: 1 }),
  } as unknown as rpc.Server;
  const text = await refusal(orderPolicyOf(server, TESTNET, POLICY));
  assert.match(text, /could not be read from the network/);
  assert.ok(text.includes(`carried restore ${POLICY} --key NAME`), text);
  assert.match(text, /nothing was built/);
  assert.doesNotMatch(text, /runs code/);
});
