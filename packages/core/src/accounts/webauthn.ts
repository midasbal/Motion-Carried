import { createHash, createPublicKey, verify as nodeVerify } from "node:crypto";
import { xdr } from "@stellar/stellar-sdk";
import { bytes, scStruct } from "../scval.js";

/** Order of the P-256 curve. A signature (r, s) and (r, n - s) are both valid; the contract wants the low form. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_N = P256_N >> 1n;

const toBig = (b: Uint8Array): bigint => BigInt(`0x${Buffer.from(b).toString("hex") || "0"}`);
const toBytes32 = (n: bigint): Uint8Array =>
  new Uint8Array(Buffer.from(n.toString(16).padStart(64, "0"), "hex"));

/** Parse an ASN.1 DER ECDSA signature (what WebAuthn authenticators return) into r || s, 64 bytes. */
export function derToRawP256(der: Uint8Array): Uint8Array {
  let i = 0;
  const need = (cond: boolean, msg: string): void => {
    if (!cond) throw new Error(`Malformed DER signature: ${msg}`);
  };
  need(der[i++] === 0x30, "expected a sequence");
  let len = der[i++] as number;
  if (len & 0x80) {
    const n = len & 0x7f;
    need(n >= 1 && n <= 2, "unsupported length form");
    len = 0;
    for (let k = 0; k < n; k++) len = (len << 8) | (der[i++] as number);
  }
  need(i + len === der.length, "length does not match");
  const readInt = (): Uint8Array => {
    need(der[i++] === 0x02, "expected an integer");
    const l = der[i++] as number;
    need(l > 0 && i + l <= der.length, "integer out of range");
    let v = der.slice(i, i + l);
    i += l;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    need(v.length <= 32, "integer too long");
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = readInt();
  const s = readInt();
  need(i === der.length, "trailing bytes");
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

/** Fold the S value into the lower half of the curve order (the canonical form). */
export function normalizeLowS(rawSignature: Uint8Array): Uint8Array {
  if (rawSignature.length !== 64) throw new Error("A P-256 signature is 64 bytes (r || s)");
  const r = rawSignature.slice(0, 32);
  const s = toBig(rawSignature.slice(32));
  if (s === 0n || s >= P256_N) throw new Error("The signature S value is out of range");
  const out = new Uint8Array(64);
  out.set(r, 0);
  out.set(s > P256_HALF_N ? toBytes32(P256_N - s) : toBytes32(s), 32);
  return out;
}

export interface WebAuthnAssertion {
  /** Raw 64 byte signature (r || s). Use derToRawP256 first when the authenticator returns DER. */
  readonly signature: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly clientDataJson: Uint8Array;
}

/**
 * Signature bytes the WebAuthn verifier expects: the XDR of the contract type
 * `WebAuthnSigData { signature, authenticator_data, client_data }`.
 */
export function encodeWebAuthnSignature(a: WebAuthnAssertion): Uint8Array {
  if (a.signature.length !== 64) throw new Error("A P-256 signature is 64 bytes (r || s)");
  const value: xdr.ScVal = scStruct({
    signature: bytes(normalizeLowS(a.signature)),
    authenticator_data: bytes(a.authenticatorData),
    client_data: bytes(a.clientDataJson),
  });
  return new Uint8Array(value.toXDR());
}

/** Key data of a passkey signer: the 65 byte uncompressed P-256 public key followed by the credential id. */
export function webAuthnKeyData(publicKey65: Uint8Array, credentialId: Uint8Array): Uint8Array {
  if (publicKey65.length !== 65 || publicKey65[0] !== 0x04) {
    throw new Error("A passkey public key is 65 bytes in uncompressed form");
  }
  const out = new Uint8Array(65 + credentialId.length);
  out.set(publicKey65, 0);
  out.set(credentialId, 65);
  return out;
}

/** Inverse of encodeWebAuthnSignature. */
export function decodeWebAuthnSignature(data: Uint8Array): WebAuthnAssertion {
  const value = xdr.ScVal.fromXDR(Buffer.from(data));
  if (value.type !== "scvMap" || !value.map)
    throw new Error("The passkey signature is not a struct");
  const fields = new Map<string, Uint8Array>();
  for (const kv of value.map) {
    if (kv.key.type === "scvSymbol" && kv.val.type === "scvBytes") {
      fields.set(Buffer.from(kv.key.sym.bytes).toString(), kv.val.bytes.value);
    }
  }
  const signature = fields.get("signature");
  const authenticatorData = fields.get("authenticator_data");
  const clientDataJson = fields.get("client_data");
  if (!signature || !authenticatorData || !clientDataJson) {
    throw new Error("The passkey signature lacks a required field");
  }
  return { signature, authenticatorData, clientDataJson };
}

export interface WebAuthnCheck {
  readonly valid: boolean;
  readonly reason?: string;
}

const refuse = (reason: string): WebAuthnCheck => ({ valid: false, reason });

/**
 * Verify a passkey assertion for a digest. The on-chain verifier checks the type,
 * the challenge, the presence and verification flags and the signature, but not
 * the relying party id or the origin; pass those here so a wrong site is refused
 * before the assertion is posted.
 */
export function verifyWebAuthnAssertion(params: {
  readonly publicKey65: Uint8Array;
  readonly digest: Uint8Array;
  readonly assertion: WebAuthnAssertion;
  readonly expectedRpId?: string;
  readonly expectedOrigin?: string;
}): WebAuthnCheck {
  const { assertion } = params;
  let client: { type?: string; challenge?: string; origin?: string };
  try {
    client = JSON.parse(Buffer.from(assertion.clientDataJson).toString()) as typeof client;
  } catch {
    return refuse("The client data is not valid JSON");
  }
  if (client.type !== "webauthn.get") return refuse("The assertion is not a get assertion");
  if (client.challenge !== Buffer.from(params.digest).toString("base64url")) {
    return refuse("The challenge is not this digest");
  }
  if (params.expectedOrigin !== undefined && client.origin !== params.expectedOrigin) {
    return refuse("The origin differs");
  }
  const auth = assertion.authenticatorData;
  if (auth.length < 37) return refuse("The authenticator data is too short");
  if (params.expectedRpId !== undefined) {
    const expected = createHash("sha256").update(params.expectedRpId).digest();
    if (!Buffer.from(auth.slice(0, 32)).equals(expected))
      return refuse("The relying party id hash differs");
  }
  const flags = auth[32] as number;
  if ((flags & 0x01) === 0) return refuse("User presence is not set");
  if ((flags & 0x04) === 0) return refuse("User verification is not set");
  const key = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(params.publicKey65.slice(1, 33)).toString("base64url"),
      y: Buffer.from(params.publicKey65.slice(33, 65)).toString("base64url"),
    },
    format: "jwk",
  });
  const signed = Buffer.concat([
    Buffer.from(auth),
    createHash("sha256").update(assertion.clientDataJson).digest(),
  ]);
  const ok = nodeVerify(
    "sha256",
    signed,
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(assertion.signature),
  );
  return ok ? { valid: true } : refuse("The signature does not verify");
}
