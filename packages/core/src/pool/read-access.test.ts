import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { delegatedSigner, ed25519Signer, externalSigner } from "../accounts/signers.js";
import type { ClassicState, SmartState } from "../proposals/revalidate.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import {
  checkMessageProof,
  messageChallenge,
  readAccessMessage,
  readTokenTarget,
  signMessage,
} from "./proof.js";
import {
  messageSignersOf,
  readAccessBody,
  readAccessBodyFromGKey,
  readAccessBodyFromPasskey,
  readAccessRequest,
} from "./read-access.js";
import type { ReadTokenIssueRequest } from "./wire.js";

const treasury = Keypair.random().publicKey();
const where = { network: "testnet", treasury, now: 1_800_000_000 } as const;

test("a request names the action, its target and the time, as the pool will read them", () => {
  const on = readAccessRequest("on", where);
  assert.equal(on.target, "none");
  assert.equal(on.at, where.now);
  assert.equal(
    on.message,
    readAccessMessage("on", { network: "testnet", treasury, target: "none", at: where.now }),
  );
  assert.equal(readAccessRequest("off", where).target, "none");
  const issue = readAccessRequest("issue", { ...where, kind: "bearer", lifetimeSeconds: 86_400 });
  assert.equal(issue.target, readTokenTarget("bearer", 86_400));
  assert.equal(issue.kind, "bearer");
  const revoke = readAccessRequest("revoke", { ...where, tokenId: "3fa9c1d20b7e4a55" });
  assert.equal(revoke.target, "3fa9c1d20b7e4a55");
});

test("a token that lives too long or not at all, and an id that is not one, are refused", () => {
  const issue = (lifetimeSeconds: number) =>
    readAccessRequest("issue", { ...where, kind: "feed", lifetimeSeconds });
  assert.throws(() => issue(0), /whole number of seconds/);
  assert.throws(() => issue(1.5), /whole number of seconds/);
  assert.throws(() => issue(91 * 86_400), /at most 90 days/);
  assert.throws(
    () => readAccessRequest("revoke", { ...where, tokenId: "mcr_nope" }),
    /16 hex characters/,
  );
});

test("a wallet's signature over the request makes the body, and a signature of anything else is refused", async () => {
  const key = Keypair.random();
  const request = readAccessRequest("issue", { ...where, kind: "bearer", lifetimeSeconds: 3_600 });
  const proof = signMessage(request.message, key);
  const body = readAccessBodyFromGKey(
    request,
    key.publicKey(),
    Uint8Array.from(Buffer.from(proof.signature, "hex")),
  ) as ReadTokenIssueRequest;
  assert.deepEqual(body, {
    at: where.now,
    proof,
    kind: "bearer",
    lifetimeSeconds: 3_600,
  });
  assert.deepEqual(await checkMessageProof(request.message, body.proof), { ok: true });
  const other = signMessage(readAccessRequest("on", where).message, key);
  assert.throws(
    () =>
      readAccessBodyFromGKey(
        request,
        key.publicKey(),
        Uint8Array.from(Buffer.from(other.signature, "hex")),
      ),
    /does not match the message/,
  );
  assert.throws(
    () =>
      readAccessBodyFromGKey(
        request,
        Keypair.random().publicKey(),
        Uint8Array.from(Buffer.from(proof.signature, "hex")),
      ),
    /does not match the message/,
  );
  assert.deepEqual(readAccessBody(readAccessRequest("on", where), proof), { at: where.now, proof });
});

const RP = "motion.example";
const sha = (b: Uint8Array | string): Buffer => createHash("sha256").update(b).digest();

test("a passkey's answer over the request makes the body, and an answer for another message is refused", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const publicKey65 = Uint8Array.from(
    Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x as string, "base64url"),
      Buffer.from(jwk.y as string, "base64url"),
    ]),
  );
  const credential = {
    publicKey65,
    credentialId: new Uint8Array(32).fill(3),
    verifier: C.webauthnVerifier,
  };
  const answerFor = (message: string) => {
    const clientDataJson = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: Buffer.from(messageChallenge(message)).toString("base64url"),
        origin: `https://${RP}`,
      }),
    );
    const authenticatorData = Buffer.concat([
      sha(RP),
      Buffer.from([0x1d]),
      Buffer.from([0, 0, 0, 1]),
    ]);
    return {
      signature: new Uint8Array(
        sign("sha256", Buffer.concat([authenticatorData, sha(clientDataJson)]), privateKey),
      ),
      authenticatorData: new Uint8Array(authenticatorData),
      clientDataJson: new Uint8Array(clientDataJson),
    };
  };
  const request = readAccessRequest("revoke", { ...where, tokenId: "3fa9c1d20b7e4a55" });
  const expect = { rpId: RP, origin: `https://${RP}` };
  const body = await readAccessBodyFromPasskey(
    request,
    credential,
    answerFor(request.message),
    expect,
  );
  assert.equal(body.at, where.now);
  assert.deepEqual(await checkMessageProof(request.message, body.proof), { ok: true });
  assert.equal((body.proof as { verifier: string }).verifier, C.webauthnVerifier);
  await assert.rejects(
    readAccessBodyFromPasskey(
      request,
      credential,
      answerFor(readAccessRequest("on", where).message),
      expect,
    ),
    /refused/,
  );
});

test("the signers that can prove a message are the classic keys with weight, or a smart treasury's live G keys and passkeys", () => {
  const [a, b] = [Keypair.random(), Keypair.random()];
  const classic: ClassicState = {
    now: 1,
    account: {
      id: treasury,
      sequence: "1",
      signers: [
        { key: a.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: b.publicKey(), weight: 0, type: "ed25519_public_key" },
        { key: "T".padEnd(56, "A"), weight: 1, type: "preauth_tx" },
      ],
      thresholds: { low: 1, medium: 1, high: 1 },
    },
  };
  assert.deepEqual(messageSignersOf(classic), [{ kind: "g-key", address: a.publicKey() }]);

  const passkeyData = new Uint8Array(70).fill(6);
  passkeyData[0] = 4;
  const rule = (
    id: number,
    validUntil: number | null,
    signers: SmartState["rules"][number]["signers"],
  ) => ({
    id,
    name: `rule ${id}`,
    scope: { kind: "default" as const },
    validUntil,
    signers,
    policies: [],
  });
  const smart: SmartState = {
    ledger: 100,
    wasmHash: "aa",
    rules: [
      rule(0, null, [
        delegatedSigner(a.publicKey()),
        ed25519Signer(C.ed25519Verifier, b.rawPublicKey()),
        externalSigner(C.webauthnVerifier, passkeyData),
        delegatedSigner(C.nativeAsset),
      ]),
      rule(1, 50, [delegatedSigner(Keypair.random().publicKey())]),
    ],
  };
  const found = messageSignersOf(smart);
  assert.deepEqual(
    found.filter((s) => s.kind === "g-key").map((s) => (s as { address: string }).address),
    [a.publicKey(), b.publicKey()],
  );
  assert.equal(found.filter((s) => s.kind === "passkey").length, 1);
});
