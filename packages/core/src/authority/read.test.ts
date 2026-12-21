import assert from "node:assert/strict";
import { test } from "node:test";
import { type Horizon, Keypair, StrKey } from "@stellar/stellar-sdk";
import { MAINNET, TESTNET } from "../network.js";
import { AccountNotFound } from "../proposals/state.js";
import { ReadRefused } from "../refused.js";
import { readAuthorityInput } from "./read.js";

const G = Keypair.random().publicKey();
const C = StrKey.encodeContract(new Uint8Array(32).fill(3));

const horizon = (load: () => Promise<unknown>): Horizon.Server =>
  ({ loadAccount: load }) as unknown as Horizon.Server;

test("a classic account is read through Horizon and written with the labels given", async () => {
  const account = {
    accountId: () => G,
    sequenceNumber: () => "5",
    signers: [{ key: G, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
  };
  const input = await readAuthorityInput(
    { horizon: horizon(async () => account) },
    TESTNET,
    G,
    true,
    { classic: (k) => `name ${k}` },
  );
  assert.equal(input.kind, "classic");
  assert.equal(input.kind === "classic" && input.labelOf?.("K"), "name K");
});

test("an account the network does not have is a typed answer, not a vague failure", async () => {
  const missing = horizon(async () => {
    throw Object.assign(new Error("Not Found"), { response: { status: 404 } });
  });
  await assert.rejects(
    readAuthorityInput({ horizon: missing }, TESTNET, G, true),
    (e: unknown) => e instanceof AccountNotFound && e.kind === "classic",
  );
});

test("a smart treasury is read on the test network only, and a reader that is needed must be given", async () => {
  await assert.rejects(
    readAuthorityInput({}, MAINNET, C, false),
    (e: unknown) => e instanceof ReadRefused && /test network only/.test(e.message),
  );
  await assert.rejects(readAuthorityInput({}, TESTNET, C, false), ReadRefused);
  await assert.rejects(readAuthorityInput({}, TESTNET, G, true), ReadRefused);
});
