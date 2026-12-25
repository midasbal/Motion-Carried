import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { buildCreatePlan, type CreateInput, TESTNET_CONTRACTS } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { CREATIONS_KEY, noteCreation, startCreation } from "./creation-record.js";
import type { ListStore } from "./passkey.js";

/**
 * The paying keys this page makes (for a creation, for an order's Send button, for an execution)
 * live in memory for one action. Nothing in the data modules may write one to a storage.
 */

const dataDir = new URL("../../../src/data/", import.meta.url);
const sources = readdirSync(dataDir)
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  .map((f) => ({ name: f, text: readFileSync(new URL(f, dataDir), "utf8") }));

test("no data module reads a key's secret out of a Keypair", () => {
  for (const s of sources) {
    assert.doesNotMatch(
      s.text,
      /\.secret\(\)|rawSecretKey\(\)|\.sign\(\)/,
      `${s.name} reads a secret`,
    );
  }
});

test("only the four storage modules write to a storage at all", () => {
  const writers = sources
    .filter((s) => /\.setItem\(|localStorage|sessionStorage|indexedDB/.test(s.text))
    .map((s) => s.name)
    .sort();
  assert.deepEqual(writers, [
    "app.ts",
    "creation-record.ts",
    "passkey.ts",
    "sent-notes.ts",
    "tokens.ts",
  ]);
});

test("the public record of a creation holds no secret and no raw key bytes", () => {
  const creator = Keypair.random();
  const passkey = (n: number) => {
    const keyData = new Uint8Array(65 + 8);
    keyData[0] = 4;
    keyData.fill(n + 1, 1);
    return {
      ref: {
        kind: "external" as const,
        verifier: TESTNET_CONTRACTS.webauthnVerifier,
        keyData,
      },
      label: `passkey ${n}`,
      here: true as const,
    };
  };
  const input: CreateInput = {
    network: "testnet",
    signers: [0, 1, 2, 3].map(passkey),
    tokens: [
      { contract: TESTNET_CONTRACTS.nativeAsset, label: "XLM", decimals: 7, limit: 1_000_0000000n },
    ],
    deployer: { address: creator.publicKey(), disposable: true },
    memberKeys: [],
  };
  const plan = buildCreatePlan(input);
  const writes: string[] = [];
  const spy: ListStore = {
    getItem: (k) => memoryBacking.get(k) ?? null,
    setItem: (k, v) => {
      memoryBacking.set(k, v);
      writes.push(`${k}=${v}`);
    },
  };
  const memoryBacking = new Map<string, string>();
  assert.ok(startCreation(spy, plan, ["passkey:a", "passkey:b"], 1000));
  assert.ok(noteCreation(spy, plan, { account: "CABC", stage: "created", step: "deployed" }, 1001));
  assert.ok(writes.length >= 2);
  const everything = writes.join("\n");
  const rawHex = Buffer.from(creator.rawSecretKey()).toString("hex");
  assert.ok(!everything.includes(creator.secret()), "the secret seed is stored");
  assert.ok(!everything.includes(rawHex), "the raw secret bytes are stored");
  assert.ok(!everything.includes(Buffer.from(creator.rawSecretKey()).toString("base64")));
  assert.ok(everything.includes(CREATIONS_KEY));
});
