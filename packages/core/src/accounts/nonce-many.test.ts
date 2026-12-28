import assert from "node:assert/strict";
import { test } from "node:test";
import { type rpc, StrKey } from "@stellar/stellar-sdk";
import { LEDGER_ENTRIES_PER_READ, nonceConsumedMany, nonceLedgerKey } from "./nonce.js";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));

function node(consumed: ReadonlySet<string>) {
  const calls: number[] = [];
  const server = {
    async getLedgerEntries(...keys: ReturnType<typeof nonceLedgerKey>[]) {
      calls.push(keys.length);
      const entries = keys.filter((k) => consumed.has(k.toXDR("base64"))).map((key) => ({ key }));
      return { entries };
    },
  } as unknown as rpc.Server;
  return { server, calls };
}

test("many nonces are read in one call up to the node's limit, and answered in the order asked", async () => {
  const asked = Array.from({ length: 5 }, (_, i) => ({ address: ACCOUNT, nonce: String(i + 1) }));
  const used = new Set([2, 4].map((i) => nonceLedgerKey(ACCOUNT, String(i)).toXDR("base64")));
  const { server, calls } = node(used);
  assert.deepEqual(await nonceConsumedMany(server, asked), [false, true, false, true, false]);
  assert.deepEqual(calls, [5], "one read for five nonces");
});

test("past the node's limit the reads are split, still few, and nothing is lost between them", async () => {
  const n = LEDGER_ENTRIES_PER_READ * 2 + 3;
  const asked = Array.from({ length: n }, (_, i) => ({ address: ACCOUNT, nonce: String(i + 1) }));
  const used = new Set(
    [1, LEDGER_ENTRIES_PER_READ + 1, n].map((i) =>
      nonceLedgerKey(ACCOUNT, String(i)).toXDR("base64"),
    ),
  );
  const { server, calls } = node(used);
  const out = await nonceConsumedMany(server, asked);
  assert.deepEqual(calls, [LEDGER_ENTRIES_PER_READ, LEDGER_ENTRIES_PER_READ, 3]);
  assert.deepEqual(
    out.flatMap((v, i) => (v ? [i + 1] : [])),
    [1, LEDGER_ENTRIES_PER_READ + 1, n],
  );
  assert.deepEqual(await nonceConsumedMany(node(new Set()).server, []), []);
});
