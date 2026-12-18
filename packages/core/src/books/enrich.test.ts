import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { collectProvenance, outgoingTransactions } from "./enrich.js";
import { NotFound } from "./read.js";
import { buildStatement } from "./statement.js";
import type { Movement } from "./types.js";

const verifiers = { ed25519: [], webauthn: [] };

function fixture() {
  const treasury = Keypair.random();
  const other = Keypair.random();
  const tx = new TransactionBuilder(new Account(treasury.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({ destination: other.publicKey(), asset: Asset.native(), amount: "5" }),
    )
    .setTimeout(60)
    .build();
  tx.sign(treasury);
  const hash = toHex(tx.hash());
  const mv = (n: number, delta: bigint, txHash: string, kind: Movement["kind"]): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects",
    ledger: 100 + n,
    closedAt: 0,
    txHash,
    asset: "native",
    delta,
    kind,
    counterparty: other.publicKey(),
  });
  const statement = buildStatement({
    network: "testnet",
    treasury: treasury.publicKey(),
    kind: "classic",
    movements: [
      mv(1, 100n, "a".repeat(64), "transfer"),
      mv(2, -50n, hash, "transfer"),
      mv(3, -1n, "b".repeat(64), "fee"),
    ],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "49", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  const horizon = {
    url: "replay://tx",
    async get<T>(path: string): Promise<T> {
      if (path === `/transactions/${hash}`) {
        return { envelope_xdr: tx.toEnvelope().toXDR("base64"), paging_token: "429496729600" } as T;
      }
      throw new NotFound(path);
    },
  };
  return { treasury, statement, hash, horizon };
}

test("only transactions that moved something out are looked up, and fees are not", () => {
  const { statement, hash } = fixture();
  assert.deepEqual(outgoingTransactions(statement), [hash]);
});

test("approvers are recovered from Horizon's envelope, and a transaction Horizon lacks says so", async () => {
  const { statement, treasury, hash, horizon } = fixture();
  const { provenance, skipped } = await collectProvenance(
    { horizon, passphrase: Networks.TESTNET, verifiers },
    statement,
    [],
  );
  assert.equal(skipped.length, 0);
  assert.equal(provenance.length, 1);
  assert.equal(provenance[0]?.txHash, hash);
  assert.deepEqual(
    provenance[0]?.approvers.map((a) => a.signer),
    [treasury.publicKey()],
  );

  const missing = await collectProvenance(
    {
      horizon: { url: "x", get: () => Promise.reject(new NotFound("/transactions/x")) },
      passphrase: Networks.TESTNET,
      verifiers,
    },
    statement,
    [],
  );
  assert.equal(missing.provenance[0]?.kind, "unrecognized");
  assert.match(missing.provenance[0]?.notes[0] ?? "", /does not have this transaction/);
});

test("past the limit the rest are named, not dropped", async () => {
  const { statement, horizon } = fixture();
  const r = await collectProvenance(
    { horizon, passphrase: Networks.TESTNET, verifiers },
    statement,
    [],
    0,
  );
  assert.equal(r.provenance.length, 0);
  assert.equal(r.skipped.length, 1);
});
