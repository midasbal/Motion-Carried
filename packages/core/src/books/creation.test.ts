import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Address,
  hash,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { verifyCreation } from "./creation.js";
import { type JsonGet, type JsonRpc, NotFound } from "./read.js";

const PASS = Networks.TESTNET;
const network = { name: "testnet", passphrase: PASS, horizonUrl: "x" } as never;

function deployment() {
  const deployer = Keypair.random();
  const salt = Buffer.alloc(32, 7);
  const wasmHash = Buffer.alloc(32, 9);
  const op = Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash,
    salt,
  });
  const tx = new TransactionBuilder(new Account(deployer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: PASS,
  })
    .addOperation(op)
    .setTimeout(0)
    .build();
  // Derived here the long way, from the protocol's definition, not through the code under test.
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(PASS)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployer.publicKey()).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  const id = StrKey.encodeContract(hash(preimage.toXDR()));
  return { id, envelope: tx.toXDR() };
}

const rpcOf = (answer: unknown): JsonRpc => ({
  url: "fake://rpc",
  async call<T>(): Promise<T> {
    return answer as T;
  },
});
const HASH = "ab".repeat(32);

test("a smart treasury's creation is checked from the transaction itself, never from a claim", async () => {
  const { id, envelope } = deployment();
  const rpc = rpcOf({ status: "SUCCESS", ledger: 4242, envelopeXdr: envelope });
  const env = { network, horizon: { get: async () => ({}) } as unknown as JsonGet, rpc };
  assert.deepEqual(await verifyCreation(env, "smart", id, HASH), { ok: true, ledger: 4242 });
  const other = deployment().id.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
  const wrong = await verifyCreation(env, "smart", other, HASH);
  assert.equal(wrong.ok, false);
  const failed = await verifyCreation(
    { ...env, rpc: rpcOf({ status: "FAILED", ledger: 1, envelopeXdr: envelope }) },
    "smart",
    id,
    HASH,
  );
  assert.equal(failed.ok, false);
  const old = await verifyCreation(
    { ...env, rpc: rpcOf({ status: "NOT_FOUND" }) },
    "smart",
    id,
    HASH,
  );
  assert.equal(old.ok, false);
  assert.match(old.ok ? "" : old.message, /seven days.*checkpoint/);
  assert.equal((await verifyCreation(env, "smart", id, "nothex")).ok, false);
});

test("a classic account's creation needs a successful create-account operation for that account", async () => {
  const account = Keypair.random().publicKey();
  const horizon = (tx: unknown, ops: unknown): JsonGet =>
    ({
      async get(path: string) {
        if (path.endsWith("/operations?limit=200")) return ops;
        if (tx === undefined) throw new NotFound(path);
        return tx;
      },
    }) as unknown as JsonGet;
  const made = { _embedded: { records: [{ type: "create_account", account }] } };
  const ok = await verifyCreation(
    { network, horizon: horizon({ successful: true, ledger: 77 }, made) },
    "classic",
    account,
    HASH,
  );
  assert.deepEqual(ok, { ok: true, ledger: 77 });
  const someoneElse = await verifyCreation(
    { network, horizon: horizon({ successful: true, ledger: 77 }, made) },
    "classic",
    Keypair.random().publicKey(),
    HASH,
  );
  assert.equal(someoneElse.ok, false);
  const missing = await verifyCreation(
    { network, horizon: horizon(undefined, made) },
    "classic",
    account,
    HASH,
  );
  assert.equal(missing.ok, false);
  const failed = await verifyCreation(
    { network, horizon: horizon({ successful: false, ledger: 77 }, made) },
    "classic",
    account,
    HASH,
  );
  assert.equal(failed.ok, false);
});
