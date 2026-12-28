import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { toHex } from "../bytes.js";
import { type Approval, passkeyContextProblem, sessionPasskeyProblem } from "./approvals.js";
import {
  CLIENT_DATA_MAX_BYTES,
  decodeWebAuthnSignature,
  derToRawP256,
  encodeWebAuthnSignature,
  normalizeLowS,
  verifyWebAuthnAssertion,
  webAuthnKeyData,
} from "./webauthn.js";

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** A software authenticator: a throwaway P-256 key, used as a test tool only. */
function makeAssertion(
  digest: Uint8Array,
  opts: {
    flags?: number;
    rpId?: string;
    origin?: string;
    challenge?: string;
    type?: string;
    extra?: Record<string, unknown>;
    pad?: number;
  } = {},
) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const pub = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x as string, "base64url"),
    Buffer.from(jwk.y as string, "base64url"),
  ]);
  const clientDataJson = Buffer.from(
    JSON.stringify({
      type: opts.type ?? "webauthn.get",
      challenge: opts.challenge ?? Buffer.from(digest).toString("base64url"),
      origin: opts.origin ?? "https://example.test",
      ...opts.extra,
      ...(opts.pad === undefined ? {} : { padding: "x".repeat(opts.pad) }),
    }),
  );
  const authenticatorData = Buffer.concat([
    createHash("sha256")
      .update(opts.rpId ?? "example.test")
      .digest(),
    Buffer.from([opts.flags ?? 0x05]),
    Buffer.from([0, 0, 0, 1]),
  ]);
  const signature = sign(
    "sha256",
    Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJson).digest()]),
    { key: privateKey, dsaEncoding: "ieee-p1363" },
  );
  return {
    pub,
    // The chain verifier takes the low S form only, so the test authenticator folds its signature.
    assertion: {
      signature: normalizeLowS(new Uint8Array(signature)),
      authenticatorData,
      clientDataJson,
    },
  };
}

/** A fixed 32 byte value standing in for a digest. */
const digest = new Uint8Array(createHash("sha256").update("motion carried test digest").digest());

test("an assertion encodes, decodes and verifies", async () => {
  const { pub, assertion } = makeAssertion(digest);
  const encoded = encodeWebAuthnSignature(assertion);
  const back = decodeWebAuthnSignature(encoded);
  assert.deepEqual(Buffer.from(back.authenticatorData), Buffer.from(assertion.authenticatorData));
  assert.deepEqual(Buffer.from(back.clientDataJson), Buffer.from(assertion.clientDataJson));
  assert.deepEqual(
    await verifyWebAuthnAssertion({
      publicKey65: pub,
      digest,
      assertion: back,
      expectedRpId: "example.test",
      expectedOrigin: "https://example.test",
    }),
    { valid: true },
  );
});

test("a wrong challenge, relying party, origin or missing flag is refused", async () => {
  const ok = makeAssertion(digest);
  const check = (a: ReturnType<typeof makeAssertion>, extra = {}) =>
    verifyWebAuthnAssertion({ publicKey65: a.pub, digest, assertion: a.assertion, ...extra });
  const why = async (a: ReturnType<typeof makeAssertion>, extra = {}) =>
    (await check(a, extra)).reason ?? "";
  assert.match(await why(makeAssertion(digest, { challenge: "AAAA" })), /challenge/);
  assert.match(await why(ok, { expectedRpId: "other.test" }), /relying party/);
  assert.match(await why(ok, { expectedOrigin: "https://other.test" }), /origin/);
  assert.match(await why(makeAssertion(digest, { flags: 0x04 })), /presence/);
  assert.match(await why(makeAssertion(digest, { flags: 0x01 })), /verification/);
  assert.match(await why(makeAssertion(digest, { flags: 0x15 })), /backup eligible/);
  assert.equal((await check(makeAssertion(digest, { flags: 0x1d }))).valid, true);
  const tampered = { ...ok, assertion: { ...ok.assertion, signature: new Uint8Array(64).fill(1) } };
  assert.equal((await check(tampered)).valid, false);
});

test("a high S value is folded to the low half", () => {
  const r = new Uint8Array(32).fill(1);
  const high = N - 5n;
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(Buffer.from(high.toString(16).padStart(64, "0"), "hex"), 32);
  const low = normalizeLowS(raw);
  assert.equal(BigInt(`0x${Buffer.from(low.slice(32)).toString("hex")}`), 5n);
  assert.deepEqual(normalizeLowS(low), low);
  assert.throws(() => normalizeLowS(new Uint8Array(63)), /64 bytes/);
});

test("a DER signature converts to r || s", () => {
  const der = Buffer.from("3006020101020102", "hex");
  const raw = derToRawP256(der);
  assert.equal(raw.length, 64);
  assert.equal(raw[31], 1);
  assert.equal(raw[63], 2);
  const padded = Buffer.from("300702020080020101", "hex");
  assert.equal(derToRawP256(padded)[31], 0x80);
  assert.throws(() => derToRawP256(Buffer.from("3000", "hex")), /integer|length|DER/);
});

test("passkey key data is the public key followed by the credential id", () => {
  const pub = new Uint8Array(65);
  pub[0] = 4;
  const kd = webAuthnKeyData(pub, Uint8Array.of(9, 9));
  assert.equal(kd.length, 67);
  assert.throws(() => webAuthnKeyData(new Uint8Array(64), Uint8Array.of(1)), /65 bytes/);
});

test("a valid assertion with a high S value is refused at verification", async () => {
  const { pub, assertion } = makeAssertion(digest);
  const check = (signature: Uint8Array) =>
    verifyWebAuthnAssertion({ publicKey65: pub, digest, assertion: { ...assertion, signature } });
  assert.equal((await check(assertion.signature)).valid, true);
  const s = BigInt(`0x${Buffer.from(assertion.signature.slice(32)).toString("hex")}`);
  const high = new Uint8Array(assertion.signature);
  high.set(Buffer.from((N - s).toString(16).padStart(64, "0"), "hex"), 32);
  const refused = await check(high);
  assert.equal(refused.valid, false);
  assert.match(refused.reason ?? "", /high S/);
});

test("a passkey approval made for another site than the ones accepted is refused, by origin and by relying party id", () => {
  const approvalOf = (opts: { rpId?: string; origin?: string }): Approval => {
    const { pub, assertion } = makeAssertion(digest, opts);
    return {
      kind: "webauthn",
      verifier: "C".repeat(56),
      keyData: toHex(pub),
      signature: toHex(encodeWebAuthnSignature(assertion)),
    };
  };
  const where = { origins: ["https://app.example.test", "http://localhost:5173"] };
  const good = approvalOf({ origin: "https://app.example.test", rpId: "app.example.test" });
  assert.equal(passkeyContextProblem(good, where), undefined);
  assert.equal(
    passkeyContextProblem(
      approvalOf({ origin: "http://localhost:5173", rpId: "localhost" }),
      where,
    ),
    undefined,
  );
  assert.match(
    passkeyContextProblem(approvalOf({ origin: "https://evil.test", rpId: "evil.test" }), where) ??
      "",
    /not one of the sites/,
  );
  // The right origin with an authenticator that signed for another relying party id.
  assert.match(
    passkeyContextProblem(
      approvalOf({ origin: "https://app.example.test", rpId: "evil.test" }),
      where,
    ) ?? "",
    /relying party id/,
  );
  // Other kinds of approval are not passkeys and are left to their own checks.
  assert.equal(
    passkeyContextProblem(
      { kind: "ed25519", verifier: "C", publicKey: "00", signature: "00" } as Approval,
      where,
    ),
    undefined,
  );
  const session = {
    approvals: [
      { scheme: "smart", approval: good },
      { scheme: "smart", approval: approvalOf({ origin: "https://evil.test", rpId: "evil.test" }) },
    ],
  };
  assert.match(sessionPasskeyProblem(session, where) ?? "", /evil\.test/);
  assert.equal(
    sessionPasskeyProblem({ approvals: [session.approvals[0] ?? null] }, where),
    undefined,
  );
});

test("only a get assertion counts: client data of another type is refused even when everything else is right", async () => {
  for (const type of ["webauthn.create", "webauthn.GET", "", "payment.get"]) {
    const a = makeAssertion(digest, { type });
    const out = await verifyWebAuthnAssertion({
      publicKey65: a.pub,
      digest,
      assertion: a.assertion,
    });
    assert.equal(out.valid, false, type);
    assert.match(out.reason ?? "", /not a get assertion/);
  }
});

test("client data is at most 1024 bytes: one more is refused before anything else is read, and exactly 1024 verifies", async () => {
  const sized = (pad: number) => makeAssertion(digest, { pad });
  const base = makeAssertion(digest).assertion.clientDataJson.length;
  // The padding field adds its own key, quotes and comma around the x characters.
  const overhead = makeAssertion(digest, { pad: 0 }).assertion.clientDataJson.length - base;
  const exact = sized(CLIENT_DATA_MAX_BYTES - base - overhead);
  assert.equal(exact.assertion.clientDataJson.length, CLIENT_DATA_MAX_BYTES);
  assert.deepEqual(
    await verifyWebAuthnAssertion({ publicKey65: exact.pub, digest, assertion: exact.assertion }),
    { valid: true },
  );
  const over = sized(CLIENT_DATA_MAX_BYTES - base - overhead + 1);
  assert.equal(over.assertion.clientDataJson.length, CLIENT_DATA_MAX_BYTES + 1);
  const out = await verifyWebAuthnAssertion({
    publicKey65: over.pub,
    digest,
    assertion: over.assertion,
  });
  assert.equal(out.valid, false);
  assert.match(out.reason ?? "", /longer than the 1024 bytes/);
});

test("crossOrigin and other fields a browser adds to the client data are not part of what the chain checks: an assertion that carries them verifies the same, and the origin is what is compared", async () => {
  for (const extra of [
    { crossOrigin: false },
    { crossOrigin: true },
    { topOrigin: "https://x.test" },
  ]) {
    const a = makeAssertion(digest, { extra });
    assert.deepEqual(
      await verifyWebAuthnAssertion({
        publicKey65: a.pub,
        digest,
        assertion: a.assertion,
        expectedOrigin: "https://example.test",
        expectedRpId: "example.test",
      }),
      { valid: true },
      JSON.stringify(extra),
    );
  }
  // What does refuse a page that is not the accepted site is the origin it reports.
  const framed = makeAssertion(digest, {
    origin: "https://evil.test",
    extra: { crossOrigin: true },
  });
  const out = await verifyWebAuthnAssertion({
    publicKey65: framed.pub,
    digest,
    assertion: framed.assertion,
    expectedOrigin: "https://example.test",
  });
  assert.equal(out.valid, false);
  assert.match(out.reason ?? "", /origin differs/);
});
