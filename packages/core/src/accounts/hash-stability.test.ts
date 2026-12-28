import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toHex } from "../bytes.js";
import type { Proposal } from "../proposals/model.js";
import { proposalId } from "../proposals/model.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  buildCreatePlan,
  deploySalt,
  type PlanSigner,
  planBody,
  renderCreatePlan,
} from "./create-plan.js";
import { passkeyLongCheck, passkeySignerText } from "./passkey-signer.js";
import { parseSignerLine } from "./signer-line.js";
import { webAuthnKeyData } from "./webauthn.js";

// Everything that is hashed or signed keeps the eight character name of a passkey. The longer check
// is display text only, so a plan, its token, the deploy salt (the treasury's address) and a proposal
// id are what they were before it existed. These values were recorded from the code before the longer
// check was added and must never change with it.

const publicKey65 = new Uint8Array([4, ...new Uint8Array(64).fill(3)]);
const credentialId = new Uint8Array(16).fill(5);
const line = passkeySignerText({ publicKey65, credentialId } as never);

const plan = () => {
  const parsed = parseSignerLine(line);
  assert.ok(parsed);
  const passkey: PlanSigner = { ref: parsed.ref, label: parsed.label };
  const edKey = (n: number): PlanSigner => {
    const parsedKey = parseSignerLine(
      `ed25519:${
        // a fixed, valid G address
        n === 1
          ? "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR"
          : "GCEO4NT2RPKTRJYKXLKQF36V2DEWZN4B2FWRKV4VYLGH6OUX76F5OH7X"
      }`,
    );
    assert.ok(parsedKey);
    return {
      ref: parsedKey.ref,
      label: parsedKey.label,
      ...(parsedKey.address ? { address: parsedKey.address } : {}),
    };
  };
  return buildCreatePlan({
    name: "fixed",
    network: "testnet",
    signers: [passkey, edKey(1), edKey(2)],
    tokens: [
      {
        contract: TESTNET_CONTRACTS.nativeAsset,
        label: "XLM",
        decimals: 7,
        limit: 1000n * 10_000_000n,
      },
    ],
    deployer: { address: "GCEO4NT2RPKTRJYKXLKQF36V2DEWZN4B2FWRKV4VYLGH6OUX76F5OH7X" },
  });
};

test("a plan with a passkey is made of the eight character name only: its token and deploy salt are fixed values", () => {
  const p = plan();
  const body = planBody(p);
  const keyData = webAuthnKeyData(publicKey65, credentialId);
  assert.match(body, /passkey [0-9a-f]{8}/);
  assert.equal(
    body.includes(passkeyLongCheck(keyData)),
    false,
    "the long check is not in the hashed text",
  );
  assert.equal(body.includes("check to compare"), false);
  // the screen around the plan carries it, so a person can read it to a teammate
  const shown = renderCreatePlan(p);
  assert.ok(shown.includes(passkeyLongCheck(keyData)), "the rendered plan shows the longer check");
  assert.ok(shown.startsWith(body), "and still begins with exactly the hashed text");
  assert.equal(p.token, "1ce2d1a9");
  assert.equal(
    toHex(deploySalt(p)),
    "c27b6f0b0800b3d0d5269af4937960742d7de855c7f74c716f37bc82421bf383",
  );
});

test("a stored proposal keeps the id it was made with", () => {
  const stored = JSON.parse(
    readFileSync(new URL("../../test-data/reference-order-proposal.json", import.meta.url), "utf8"),
  ) as Proposal;
  assert.equal(proposalId(stored), stored.id);
  assert.equal(stored.id.slice(0, 8), "47bb3220");
});
