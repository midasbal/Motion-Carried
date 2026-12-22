import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import type { RuleView } from "../accounts/rules.js";
import { orderLedgerKey } from "../orders/keys.js";
import { STANDING_ORDER_WASM_HASH } from "../orders/pin.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { buildDependencies, type InstanceInfo } from "./dependencies.js";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const POLICY = StrKey.encodeContract(Buffer.alloc(32, 7));
const PAYEE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));

const orderRule = (id: number): RuleView => ({
  id,
  name: `rent ${id}`,
  scope: { kind: "call", contract: C.nativeAsset },
  validUntil: null,
  signers: [],
  policies: [
    {
      address: POLICY,
      kind: "standing-order",
      order: {
        token: C.nativeAsset,
        payee: PAYEE,
        amount: 5n,
        periodSeconds: 60n,
        payments: 3,
        paymentsLeft: 3,
        nextDue: 1n,
      },
    },
  ],
});

test("each standing order's entry is a dependency of its own, kept alive with the rest", () => {
  const instances = new Map<string, InstanceInfo>([
    [ACCOUNT, { kind: "wasm", wasmHash: "aa".repeat(32) }],
    [POLICY, { kind: "wasm", wasmHash: STANDING_ORDER_WASM_HASH }],
    [C.nativeAsset, { kind: "stellar-asset" }],
  ]);
  const deps = buildDependencies({
    subject: ACCOUNT,
    smart: true,
    rules: [orderRule(3), orderRule(5)],
    instances,
    footprint: [orderLedgerKey(POLICY, ACCOUNT, 3)],
  });
  const keys = deps.map((d) => d.keyXdr);
  assert.equal(new Set(keys).size, keys.length, "no duplicates, though a read touched one");
  for (const id of [3, 5]) {
    const want = orderLedgerKey(POLICY, ACCOUNT, id).toXDR("base64");
    const found = deps.find((d) => d.keyXdr === want);
    assert.ok(found, `rule ${id}`);
    assert.equal(found?.role, "storage");
    assert.equal(found?.address, POLICY);
    assert.match(found?.label ?? "", new RegExp(`standing order of rule ${id}`));
  }
  const policy = deps.find((d) => d.kind === "contract-instance" && d.address === POLICY);
  assert.equal(policy?.label, "standing order policy");
  assert.ok(
    deps.some((d) => d.kind === "contract-code" && d.codeHash === STANDING_ORDER_WASM_HASH),
  );
});
