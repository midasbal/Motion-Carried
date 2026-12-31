import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { buildCreatePlan, type CreateInput, TESTNET_CONTRACTS } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { CREATIONS_KEY, noteCreation, startCreation } from "./creation-record.js";
import type { ListStore } from "./passkey.js";

/**
 * The paying keys this page makes (for a creation, for an order's Send button, for an execution)
 * live in memory for one action. Nothing in the page may write one to a storage or read its secret.
 */

const webSrc = new URL("../../../src/", import.meta.url);

/** Every source of the page, pages and signers included, not only the data modules: a page makes paying keys too. */
function walk(dir: URL): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      out.push(...walk(new URL(`${entry.name}/`, dir)));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push({
        name: new URL(entry.name, dir).pathname.slice(webSrc.pathname.length),
        text: readFileSync(new URL(entry.name, dir), "utf8"),
      });
    }
  }
  return out;
}
const sources = walk(webSrc);

test("the scan reads the pages and the other folders too, not only the data modules", () => {
  const names = sources.map((s) => s.name);
  for (const expected of ["data/execute.ts", "pages/create.tsx", "error-boundary.tsx"]) {
    assert.ok(names.includes(expected), `${expected} is not scanned`);
  }
});

test("no source of the page reads a key's secret out of a Keypair", () => {
  for (const s of sources) {
    assert.doesNotMatch(
      s.text,
      /\.secret\(\)|rawSecretKey\(\)|\.sign\(\)/,
      `${s.name} reads a secret`,
    );
  }
});

test("nothing is written to the console but the error boundary's one line, which names no key", () => {
  const calls = sources.flatMap((s) =>
    [...s.text.matchAll(/\bconsole\.\w+\(([^)]*)\)/g)].map((m) => ({
      name: s.name,
      args: m[1] ?? "",
    })),
  );
  assert.deepEqual(
    calls.map((c) => c.name),
    ["error-boundary.tsx"],
    "a console call appeared outside the error boundary",
  );
  assert.equal(calls[0]?.args, '"A page stopped drawing:", error, info.componentStack');
});

test("only the storage modules and the passkey page write to a storage at all", () => {
  const writers = sources
    .filter((s) => /\.setItem\(|localStorage|sessionStorage|indexedDB/.test(s.text))
    .map((s) => s.name)
    .sort();
  assert.deepEqual(writers, [
    "data/app.ts",
    "data/creation-record.ts",
    "data/guide.ts",
    "data/passkey.ts",
    "data/sent-notes.ts",
    "data/tokens.ts",
    "design/boot.ts",
    "pages/passkey.tsx",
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
