import assert from "node:assert/strict";
import { test } from "node:test";
import { proposalFromFixture } from "../fixtures.js";
import { authDigest, authDigestPreimage, UnsupportedSchemeError } from "./digest.js";
import { digestFingerprint, summarizeContexts, verifySmartProposal } from "./proposal.js";
import {
  listMappedWasm,
  lookupWasm,
  requireSupportedWasm,
  UnsupportedAccountError,
} from "./registry.js";

const ed = () => proposalFromFixture("smart-ed25519.json").proposal;
const del = () => proposalFromFixture("smart-delegated.json").proposal;

test("recorded Ed25519 proposal: payload and digest are recomputed to the recorded values", () => {
  const v = verifySmartProposal(ed());
  assert.equal(
    Buffer.from(v.digest).toString("hex"),
    "55cb7cf71898a3f997c36dcaf8558c4c15ab82f2245de21ec3fee4657c174a30",
  );
  assert.equal(v.contexts.length, 1);
  assert.equal(v.contexts[0]?.function, "transfer");
});

test("recorded delegated proposal verifies", () => {
  const v = verifySmartProposal(del());
  assert.equal(
    Buffer.from(v.digest).toString("hex"),
    "5eeb96c73c7339bc7f98be1b797e8f6bce7ab67a218cc262912c089f46ec843e",
  );
});

test("any changed field is refused", () => {
  const p = ed();
  assert.throws(() => verifySmartProposal({ ...p, expiryLedger: p.expiryLedger + 1 }), /expiry/);
  assert.throws(() => verifySmartProposal({ ...p, ruleIds: [1] }), /digest|preimage/);
  assert.throws(() => verifySmartProposal({ ...p, digest: "00".repeat(32) }), /digest/);
  assert.throws(() => verifySmartProposal({ ...p, payload: "11".repeat(32) }), /payload/);
  assert.throws(() => verifySmartProposal({ ...p, account: del().account }), /different account/);
  assert.throws(
    () => verifySmartProposal({ ...p, call: { ...p.call, function: "approve" } }),
    /differs/,
  );
  const args = [...p.call.args];
  args[0] = del().call.args[0] as string;
  assert.throws(() => verifySmartProposal({ ...p, call: { ...p.call, args } }), /differs|digest/);
});

test("the rule ids are part of the digest", () => {
  const p = ed();
  const payload = Buffer.from(p.payload, "hex");
  const a = authDigest("preimage-v1", p.account, [0], payload);
  const b = authDigest("preimage-v1", p.account, [1], payload);
  assert.notDeepEqual(a, b);
  assert.throws(() => authDigestPreimage(p.account, [0], new Uint8Array(31)), /32 bytes/);
});

test("the legacy digest is a typed placeholder that refuses", () => {
  const p = ed();
  assert.throws(
    () => authDigest("legacy-concat", p.account, [0], Buffer.from(p.payload, "hex")),
    UnsupportedSchemeError,
  );
});

test("the registry fails closed on unknown and unverified hashes", () => {
  assert.equal(requireSupportedWasm(ed().wasmHash).scheme, "preimage-v1");
  assert.equal(requireSupportedWasm(ed().wasmHash.toUpperCase()).status, "supported");
  assert.throws(() => requireSupportedWasm("00".repeat(32)), UnsupportedAccountError);
  const legacy = listMappedWasm().find((m) => m.scheme === "legacy-concat");
  assert.ok(legacy);
  assert.throws(() => requireSupportedWasm(legacy.hash), /not verified/);
  assert.ok(lookupWasm(legacy.hash));
  assert.throws(
    () => verifySmartProposal({ ...ed(), wasmHash: "00".repeat(32) }),
    UnsupportedAccountError,
  );
});

test("contexts are listed in tree order", () => {
  const v = verifySmartProposal(ed());
  assert.deepEqual(
    summarizeContexts(v.entry).map((c) => c.depth),
    [0],
  );
});

test("the fingerprint is four groups of four hex characters", () => {
  assert.equal(digestFingerprint("55cb7cf71898a3f9aaaa"), "55cb 7cf7 1898 a3f9");
});
