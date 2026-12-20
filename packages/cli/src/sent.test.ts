import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SentRecord } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { removeSent, saveSent } from "./sent.js";

const record = (network: string): SentRecord =>
  ({
    format: "motion-carried-sent",
    version: 1,
    proposal: "a".repeat(64),
    network,
    treasury: Keypair.random().publicKey(),
    chunk: 0,
    txHash: "b".repeat(64),
    at: 1_800_000_000,
    validUntil: 1_800_000_600,
    guard: { kind: "sequence", sequence: "101" },
  }) as SentRecord;

test("a note is named by one of the two networks, and a network that climbs out of the folder is refused", (t) => {
  const root = mkdtempSync(join(tmpdir(), "carried-sent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state", "sent");
  saveSent(dir, record("testnet"));
  assert.deepEqual(readdirSync(dir), [`testnet-${"a".repeat(64)}-0.json`]);
  for (const name of ["../../../tmp/evil", "../x", "mainnet/../../x", "Testnet", ""]) {
    assert.throws(() => saveSent(dir, record(name)), /Unknown network/, JSON.stringify(name));
    assert.throws(() => removeSent(dir, record(name)), /Unknown network/, JSON.stringify(name));
  }
  assert.ok(!existsSync(join(root, "tmp")));
  assert.equal(readdirSync(dir).length, 1);
});
