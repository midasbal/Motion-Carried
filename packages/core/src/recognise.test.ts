import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Keypair,
  MuxedAccount,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { type AuditPack, buildAuditPack } from "./books/audit.js";
import { readClassicBalances, scanClassicAccount } from "./books/read.js";
import { type ChainRecording, replayHorizon } from "./books/replay.js";
import { buildStatement } from "./books/statement.js";
import { loadFixture } from "./fixtures.js";
import { BUNDLE_FORMAT } from "./pool/bundle.js";
import { recognise } from "./recognise.js";

const ID = "ab".repeat(32);
const G = Keypair.random().publicKey();
const C = StrKey.encodeContract(new Uint8Array(32).fill(7));

const envelope = (): string => {
  const tx = new TransactionBuilder(new Account(G, "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "9" }))
    .setTimeout(30)
    .build();
  return tx.toXDR();
};

async function pack(): Promise<AuditPack> {
  const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
    "books-classic.json",
  ) as ChainRecording & { accounts: Record<string, { label: string }> };
  const id = Object.entries(rec.accounts).find(([, v]) => v.label === "A")?.[0] ?? "";
  const h = replayHorizon(rec);
  const bal = await readClassicBalances(h, id);
  const scan = await scanClassicAccount(h, id);
  const statement = buildStatement({
    network: "testnet",
    treasury: id,
    kind: "classic",
    movements: scan.movements,
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: scan.throughLedger, gaps: scan.gaps },
    chain: bal.balances,
    builtAt: 1_800_000_000,
  });
  return buildAuditPack({ statement, provenance: [], proposals: [], createdAt: 1_800_000_000 });
}

test("64 hex characters are a proposal id or a transaction hash, trimmed and in lower case", () => {
  assert.deepEqual(recognise(`  ${ID}\n`), { kind: "proposal-or-transaction-id", id: ID });
  assert.deepEqual(recognise(ID.toUpperCase()), { kind: "proposal-or-transaction-id", id: ID });
  assert.equal(recognise(ID.slice(1)).kind, "unknown");
  assert.equal(recognise(`${ID}0`).kind, "unknown");
});

test("a G address and a C address are treasuries, and a muxed address is explained", () => {
  assert.deepEqual(recognise(G), { kind: "treasury", address: G, classic: true });
  assert.deepEqual(recognise(` ${C} `), { kind: "treasury", address: C, classic: false });
  const muxed = recognise(new MuxedAccount(new Account(G, "1"), "5").accountId());
  assert.equal(muxed.kind, "unknown");
  assert.match((muxed as { reason: string }).reason, /muxed/);
});

test("the base64 of a transaction envelope is a transaction, anything else base64 is not", () => {
  const x = envelope();
  assert.deepEqual(recognise(x), { kind: "transaction-xdr", xdr: x });
  assert.equal(recognise("AAAAAAAAAAAA").kind, "unknown");
  assert.equal(recognise("not base64 at all").kind, "unknown");
});

test("a proposal file is recognised by its format and left to parseBundle to verify", () => {
  const text = JSON.stringify({ format: BUNDLE_FORMAT, version: 1 });
  assert.deepEqual(recognise(text), { kind: "proposal-bundle", text });
});

test("an audit pack is parsed; JSON of another shape and text that is not JSON say why", async () => {
  const p = await pack();
  const found = recognise(JSON.stringify(p));
  assert.equal(found.kind, "audit-pack");
  assert.equal((found as { pack: AuditPack }).pack.digest, p.digest);
  const other = recognise('{"hello": 1}');
  assert.equal(other.kind, "unknown");
  assert.match((other as { reason: string }).reason, /audit pack/);
  assert.match((recognise("{ nope") as { reason: string }).reason, /not JSON/);
});

test("nothing, garbage and a secret key are refused in a sentence that never repeats the input", () => {
  assert.equal(recognise("   ").kind, "unknown");
  const garbage = recognise("hello there");
  assert.equal(garbage.kind, "unknown");
  const secret = Keypair.random().secret();
  const refused = recognise(secret);
  assert.equal(refused.kind, "unknown");
  assert.ok(!(refused as { reason: string }).reason.includes(secret));
  assert.match((refused as { reason: string }).reason, /secret key/);
});
