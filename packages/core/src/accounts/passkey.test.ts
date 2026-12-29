import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { loadFixture, proposalFromFixture } from "../fixtures.js";
import { verifyApproval, type WebAuthnApproval } from "./approvals.js";
import {
  approvalFromAssertion,
  assertionRequest,
  creationRequest,
  type PasskeyCredential,
  parseRegistration,
  passkeyKeyDataHex,
  publicKeyFromSpki,
} from "./passkey.js";
import { verifySmartProposal } from "./proposal.js";
import {
  decodeWebAuthnSignature,
  derToRawP256,
  normalizeLowS,
  verifyWebAuthnAssertion,
} from "./webauthn.js";

// A software authenticator, used as a test tool only: it builds the same byte layouts a
// browser hands over (attestation object, authenticator data, client data, DER signature).

function cbor(v: unknown): Buffer {
  const head = (major: number, n: number): Buffer => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) {
    return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  }
  throw new Error("unsupported");
}

const sha = (b: Uint8Array | string): Buffer => createHash("sha256").update(b).digest();
const RP = "motion.example";
const ORIGIN = "https://motion.example";

function makePasskey(flags = 0x45, credentialId = Buffer.alloc(32, 7)) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x as string, "base64url");
  const y = Buffer.from(jwk.y as string, "base64url");
  const cose = cbor(
    new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]),
  );
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(credentialId.length);
  const authData = Buffer.concat([
    sha(RP),
    Buffer.from([flags]),
    Buffer.from([0, 0, 0, 0]),
    Buffer.alloc(16),
    idLen,
    credentialId,
    cose,
  ]);
  const attestationObject = cbor(
    new Map<string, unknown>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
  const spki = publicKey.export({ format: "der", type: "spki" });
  return { privateKey, attestationObject, spki, x, y, credentialId };
}

function answer(
  p: ReturnType<typeof makePasskey>,
  digest: Uint8Array,
  opts: { flags?: number; high?: boolean; rp?: string; extra?: boolean } = {},
) {
  const client = JSON.stringify({
    type: "webauthn.get",
    challenge: Buffer.from(digest).toString("base64url"),
    origin: ORIGIN,
    crossOrigin: false,
    ...(opts.extra
      ? { other_keys_can_be_added_here: "do not compare clientDataJSON against a template" }
      : {}),
  });
  const clientDataJson = Buffer.from(client);
  const authenticatorData = Buffer.concat([
    sha(opts.rp ?? RP),
    Buffer.from([opts.flags ?? 0x1d]),
    Buffer.from([0, 0, 0, 9]),
  ]);
  const msg = Buffer.concat([authenticatorData, sha(clientDataJson)]);
  let signature: Buffer = sign("sha256", msg, p.privateKey); // DER, either S half
  if (opts.high) {
    // Re-encode with the high S value (n - s), as some authenticators return.
    const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const rawSig = sign("sha256", msg, { key: p.privateKey, dsaEncoding: "ieee-p1363" });
    const s = BigInt(`0x${rawSig.subarray(32).toString("hex")}`);
    const hi = s > n >> 1n ? s : n - s;
    const rawHigh = Buffer.concat([
      rawSig.subarray(0, 32),
      Buffer.from(hi.toString(16).padStart(64, "0"), "hex"),
    ]);
    signature = rawHigh;
  }
  return {
    credentialId: new Uint8Array(p.credentialId),
    signature: new Uint8Array(signature),
    authenticatorData: new Uint8Array(authenticatorData),
    clientDataJson: new Uint8Array(clientDataJson),
  };
}

const proposal = () => proposalFromFixture("smart-ed25519.json").proposal;
const VERIFIER = "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F";

test("a registration is read: key, credential id, flags", () => {
  const p = makePasskey();
  const reg = parseRegistration({
    attestationObject: new Uint8Array(p.attestationObject),
    rpId: RP,
    spkiPublicKey: new Uint8Array(p.spki),
  });
  assert.deepEqual(Buffer.from(reg.credentialId), p.credentialId);
  assert.equal(reg.publicKey65.length, 65);
  assert.deepEqual(Buffer.from(reg.publicKey65.slice(1, 33)), p.x);
  assert.equal(reg.backupEligible, false);
  assert.equal(passkeyKeyDataHex(reg).length, (65 + 32) * 2);
  assert.deepEqual(
    Buffer.from(publicKeyFromSpki(new Uint8Array(p.spki))),
    Buffer.from(reg.publicKey65),
  );
});

test("a registration for another site, without verification, or with another key is refused", () => {
  const p = makePasskey();
  const bytes = new Uint8Array(p.attestationObject);
  assert.throws(
    () => parseRegistration({ attestationObject: bytes, rpId: "other.example" }),
    /different site/,
  );
  const noUv = makePasskey(0x41);
  assert.throws(
    () =>
      parseRegistration({ attestationObject: new Uint8Array(noUv.attestationObject), rpId: RP }),
    /user verification/,
  );
  const other = makePasskey();
  assert.throws(
    () =>
      parseRegistration({
        attestationObject: bytes,
        rpId: RP,
        spkiPublicKey: new Uint8Array(other.spki),
      }),
    /differs/,
  );
  const longId = makePasskey(0x45, Buffer.alloc(200, 1));
  assert.throws(
    () =>
      parseRegistration({ attestationObject: new Uint8Array(longId.attestationObject), rpId: RP }),
    /too long/,
  );
});

test("the creation request asks for a discoverable, verified ES256 passkey with a fresh user id", () => {
  const a = creationRequest({ rpId: RP, rpName: "Motion Carried", name: "signer-1" });
  const b = creationRequest({ rpId: RP, rpName: "Motion Carried", name: "signer-2" });
  assert.equal(a.user.id.length, 16);
  assert.notDeepEqual(a.user.id, b.user.id);
  assert.equal(a.authenticatorSelection.residentKey, "required");
  assert.equal(a.authenticatorSelection.userVerification, "required");
  assert.deepEqual(a.pubKeyCredParams, [{ type: "public-key", alg: -7 }]);
});

test("the assertion request carries the verified proposal digest as its challenge", () => {
  const p = proposal();
  const req = assertionRequest(p, { rpId: RP });
  assert.deepEqual(req.challenge, verifySmartProposal(p).digest);
  assert.equal(req.allowCredentials, undefined);
  assert.throws(() => assertionRequest({ ...p, digest: "00".repeat(32) }, { rpId: RP }), /digest/);
});

test("an assertion becomes an approval, with a high S, backup flags and extra client data", async () => {
  const p = proposal();
  const pk = makePasskey();
  const reg = parseRegistration({
    attestationObject: new Uint8Array(pk.attestationObject),
    rpId: RP,
  });
  const digest = verifySmartProposal(p).digest;
  for (const opts of [{}, { high: true }, { extra: true }, { flags: 0x5d }]) {
    const approval = await approvalFromAssertion(p, [reg], VERIFIER, answer(pk, digest, opts), {
      rpId: RP,
      origin: ORIGIN,
    });
    assert.deepEqual(await verifyApproval(p, approval), { valid: true });
    const sig = decodeWebAuthnSignature(Buffer.from(approval.signature, "hex"));
    // low S: the top bit of the S half is clear after folding
    assert.ok((sig.signature[32] as number) < 0x80);
  }
});

test("answers from the wrong passkey, site, digest or flags are refused before posting", async () => {
  const p = proposal();
  const pk = makePasskey();
  const reg = parseRegistration({
    attestationObject: new Uint8Array(pk.attestationObject),
    rpId: RP,
  });
  const digest = verifySmartProposal(p).digest;
  const go = (a: ReturnType<typeof answer>, signers: PasskeyCredential[] = [reg]) =>
    approvalFromAssertion(p, signers, VERIFIER, a, { rpId: RP, origin: ORIGIN });
  const stranger = makePasskey(0x45, Buffer.alloc(32, 9));
  await assert.rejects(go(answer(stranger, digest)), /not one of this treasury's signers/);
  await assert.rejects(go(answer(pk, digest, { rp: "other.example" })), /relying party/);
  await assert.rejects(go(answer(pk, new Uint8Array(32).fill(1))), /challenge/);
  await assert.rejects(go(answer(pk, digest, { flags: 0x01 })), /verification/);
  const keyMismatch = { ...reg, publicKey65: new Uint8Array(65).fill(4) };
  await assert.rejects(go(answer(pk, digest), [keyMismatch]), /refused/);
});

test("approval key data is the 65 byte key followed by the credential id", async () => {
  const p = proposal();
  const pk = makePasskey();
  const reg = parseRegistration({
    attestationObject: new Uint8Array(pk.attestationObject),
    rpId: RP,
  });
  const a: WebAuthnApproval = await approvalFromAssertion(
    p,
    [reg],
    VERIFIER,
    answer(pk, verifySmartProposal(p).digest),
    { rpId: RP, origin: ORIGIN },
  );
  assert.equal(a.keyData, passkeyKeyDataHex(reg));
  assert.equal(a.keyData.slice(0, 2), "04");
});

// Real answers from Chromium (virtual authenticator): variable length DER signatures, some with a
// high S value, a client data object with an extra field, origin with a port.
interface ChromeFixture {
  rpId: string;
  creates: {
    origin: string;
    credentialId: string;
    attestationObject: string;
    publicKeySpki: string;
  }[];
  gets: {
    origin: string;
    credentialId: string;
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
  }[];
}

test("real Chromium answers register, fold to low S and verify", async () => {
  const fx = loadFixture<ChromeFixture>("chrome-passkey.json");
  const b = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
  assert.ok(fx.gets.length >= 2);
  for (const g of fx.gets) {
    const create = fx.creates.find((c) => c.credentialId === g.credentialId);
    assert.ok(create);
    const reg = parseRegistration({
      attestationObject: b(create.attestationObject),
      rpId: fx.rpId,
      spkiPublicKey: b(create.publicKeySpki),
    });
    const client = JSON.parse(Buffer.from(g.clientDataJSON, "base64").toString()) as {
      challenge: string;
      crossOrigin?: boolean;
    };
    assert.equal(client.crossOrigin, false, "Chromium adds a crossOrigin field");
    const digest = new Uint8Array(Buffer.from(client.challenge, "base64url"));
    const raw = derToRawP256(b(g.signature));
    const low = normalizeLowS(raw);
    assert.ok((low[32] as number) < 0x80);
    const check = await verifyWebAuthnAssertion({
      publicKey65: reg.publicKey65,
      digest,
      assertion: {
        signature: low,
        authenticatorData: b(g.authenticatorData),
        clientDataJson: b(g.clientDataJSON),
      },
      expectedRpId: fx.rpId,
      expectedOrigin: g.origin,
    });
    assert.deepEqual(check, { valid: true });
    // The original signature is accepted only when it is already low S; a high S one is refused
    // because the chain verifier refuses it, even though Web Crypto would verify it.
    const asIs = await verifyWebAuthnAssertion({
      publicKey65: reg.publicKey65,
      digest,
      assertion: {
        signature: raw,
        authenticatorData: b(g.authenticatorData),
        clientDataJson: b(g.clientDataJSON),
      },
    });
    const wasLow = Buffer.from(raw).equals(Buffer.from(low));
    assert.equal(asIs.valid, wasLow);
    if (!wasLow) assert.match(asIs.reason ?? "", /high S/);
  }
});
