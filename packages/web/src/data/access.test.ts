import assert from "node:assert/strict";
import { test } from "node:test";
import { signMessage, toBase64 } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import {
  type AccessTarget,
  accessConfirmLabel,
  accessOffLabel,
  accessRequest,
  accessSentence,
  loadAccess,
  parseSignature,
  proveAccess,
  sendAccess,
} from "./access.js";
import { fakePool, TOKEN, testApp } from "./test-support.js";

const TREASURY = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

test("the text a signer signs names the action, the network and the treasury, and a token's life is checked", () => {
  const app = testApp(fakePool({}));
  const on = accessRequest(app, TREASURY, { kind: "on" }, true);
  assert.equal(on.action, "on");
  assert.ok(on.message.includes(TREASURY) && on.message.includes("testnet"));
  assert.match(
    accessSentence(on, TREASURY),
    /^Turn private reads on for C.*signed by a current signer/,
  );
  const issue = accessRequest(app, TREASURY, { kind: "issue", days: 7 }, true);
  assert.equal(issue.action === "issue" && issue.lifetimeSeconds, 7 * 86400);
  assert.match(accessSentence(issue, TREASURY), /valid 7 days/);
  for (const days of [0, 91, 1.5, Number.NaN]) {
    assert.throws(
      () => accessRequest(app, TREASURY, { kind: "issue", days }, true),
      /whole number from 1 to 90/,
    );
  }
  assert.throws(
    () => accessRequest(app, TREASURY, { kind: "revoke", tokenId: "short" }, true),
    /16 hex/,
  );
});

test("a pasted signature is hexadecimal or base64 of 64 bytes, nothing else", () => {
  const bytes = new Uint8Array(64).map((_, i) => i);
  assert.deepEqual(parseSignature(toBase64(bytes)), bytes);
  assert.deepEqual(parseSignature(` ${Buffer.from(bytes).toString("hex")} `), bytes);
  assert.throws(() => parseSignature("abcd"), /64 bytes/);
  assert.throws(() => parseSignature("!!!"), /64 bytes/);
});

test("a signature pasted for the message is turned into the pool's body; another signer's or another message's is refused", async () => {
  const app = testApp(fakePool({}));
  const key = Keypair.random();
  const target: AccessTarget = {
    treasury: TREASURY,
    signers: [{ kind: "g-key", address: key.publicKey() }],
  };
  const request = accessRequest(app, TREASURY, { kind: "off" }, true);
  const good = signMessage(request.message, key).signature;
  const body = await proveAccess(app, target, request, {
    kind: "paste",
    address: key.publicKey(),
    signature: good,
  });
  assert.equal(body.at, request.at);
  assert.equal("publicKey" in body.proof && body.proof.publicKey, key.publicKey());
  const other = signMessage("another message", key).signature;
  await assert.rejects(
    proveAccess(app, target, request, {
      kind: "paste",
      address: key.publicKey(),
      signature: other,
    }),
    /does not match the message/,
  );
  const stranger = Keypair.random();
  await assert.rejects(
    proveAccess(app, target, request, {
      kind: "paste",
      address: stranger.publicKey(),
      signature: signMessage(request.message, stranger).signature,
    }),
    /is not a current signer/,
  );
  await assert.rejects(
    proveAccess(app, { ...target, signers: [] }, request, {
      kind: "passkey",
      kit: undefined as never,
    }),
    /No passkey is a current signer/,
  );
});

test("an issued token is returned once and kept in the browser's store; revoking and turning off forget it", async () => {
  const pool = fakePool({
    [`/v1/treasuries/${TREASURY}/read-tokens`]: {
      token: TOKEN,
      info: { id: "1".repeat(16), kind: "bearer", issuer: "G", issuedAt: 1000, expiresAt: 5000 },
    },
    [`/v1/treasuries/${TREASURY}/private`]: {},
    [`/v1/treasuries/${TREASURY}/read-tokens/${"1".repeat(16)}`]: { revoked: "1" },
  });
  const app = testApp(pool);
  const key = Keypair.random();
  const body = async (kind: "issue" | "off" | "revoke") => {
    const request =
      kind === "issue"
        ? accessRequest(app, TREASURY, { kind, days: 30 }, true)
        : kind === "off"
          ? accessRequest(app, TREASURY, { kind }, true)
          : accessRequest(app, TREASURY, { kind, tokenId: "1".repeat(16) }, true);
    return { request, body: { at: request.at, proof: signMessage(request.message, key) } };
  };
  const issue = await body("issue");
  const done = await sendAccess(app, TREASURY, issue.request, issue.body, false);
  assert.equal(done.issued, TOKEN);
  assert.ok(!done.text.includes(TOKEN), "the sentence never carries the secret");
  assert.equal(app.tokens.list().length, 1);
  const revoke = await body("revoke");
  assert.match(
    (await sendAccess(app, TREASURY, revoke.request, revoke.body, false)).text,
    /Revoked read token/,
  );
  assert.equal(app.tokens.list().length, 0);
  await sendAccess(app, TREASURY, issue.request, issue.body, true);
  assert.equal(app.tokens.list()[0]?.where, "tab");
  const off = await body("off");
  assert.match(
    (await sendAccess(app, TREASURY, off.request, off.body, false)).text,
    /forgotten in this browser/,
  );
  assert.equal(app.tokens.list().length, 0);
});

test("on the main network the section says so and reads nothing", async () => {
  const pool = fakePool({});
  const main = await loadAccess(testApp(pool, undefined, { VITE_NETWORK: "mainnet" }), TREASURY);
  assert.equal(main.kind, "unavailable");
  assert.match(main.kind === "unavailable" ? main.why : "", /only reads from mainnet/);
  assert.deepEqual(pool.calls, []);
});

test("nothing is signed until the confirmation box is ticked, and the box names the treasury and the days", () => {
  const app = testApp(fakePool({}));
  for (const action of [
    { kind: "on" },
    { kind: "off" },
    { kind: "issue", days: 7 },
    { kind: "revoke", tokenId: "1".repeat(16) },
  ] as const) {
    assert.throws(
      () => accessRequest(app, TREASURY, action, false),
      /Tick the box.*Nothing was signed/,
    );
  }
  const label = accessConfirmLabel(TREASURY, 7);
  assert.ok(label.includes(TREASURY) && label.includes("valid 7 days"));
  // Turning private reads off is confirmed on its own, never by the box that covers the other actions.
  assert.ok(!label.includes("off") && !label.includes("revoke every token"));
  const off = accessOffLabel(TREASURY);
  assert.ok(
    off.includes(TREASURY) && off.includes("off") && off.includes("revoke every read token"),
  );
});
