import { hash } from "@stellar/stellar-sdk";
import { concatBytes, equalBytes, fromUtf8, randomBytes, toHex, utf8 } from "../bytes.js";
import { signingNetwork } from "../network.js";
import type { WebAuthnApproval } from "./approvals.js";
import { type SmartProposal, verifySmartProposal } from "./proposal.js";
import {
  AUTH_FLAG_AT,
  AUTH_FLAG_BE,
  AUTH_FLAG_BS,
  AUTH_FLAG_UP,
  AUTH_FLAG_UV,
  derToRawP256,
  encodeWebAuthnSignature,
  normalizeLowS,
  verifyWebAuthnAssertion,
  webAuthnKeyData,
} from "./webauthn.js";

/**
 * Everything a browser needs to run passkey flows for a treasury, kept free of
 * browser types so it can be tested in Node: this module builds the requests,
 * reads the answers and decides whether an answer is acceptable. The only code
 * outside it is the two calls to `navigator.credentials`.
 */

// ---------------------------------------------------------------- CBOR

type Cbor = number | bigint | string | boolean | null | Uint8Array | Cbor[] | Map<Cbor, Cbor>;

/** The small subset of CBOR that authenticators emit: definite lengths only. */
function readCbor(b: Uint8Array, at: number, depth = 0): { value: Cbor; next: number } {
  if (depth > 8) throw new Error("The passkey data is nested too deeply");
  const head = b[at];
  if (head === undefined) throw new Error("The passkey data ended early");
  const major = head >> 5;
  const info = head & 31;
  let pos = at + 1;
  let arg: number | bigint;
  if (info < 24) arg = info;
  else if (info >= 24 && info <= 27) {
    const size = 1 << (info - 24);
    if (pos + size > b.length) throw new Error("The passkey data ended early");
    let n = 0n;
    for (let i = 0; i < size; i++) n = (n << 8n) | BigInt(b[pos + i] as number);
    pos += size;
    arg = n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
  } else if (major === 7 && info >= 20 && info <= 22) {
    arg = info;
  } else {
    throw new Error("The passkey data uses a CBOR form that is not supported");
  }
  const len = (): number => {
    if (typeof arg !== "number") throw new Error("The passkey data has an oversized item");
    return arg;
  };
  switch (major) {
    case 0:
      return { value: arg, next: pos };
    case 1:
      return { value: typeof arg === "bigint" ? -1n - arg : -1 - arg, next: pos };
    case 2:
    case 3: {
      const end = pos + len();
      if (end > b.length) throw new Error("The passkey data ended early");
      const slice = b.slice(pos, end);
      return { value: major === 2 ? slice : fromUtf8(slice), next: end };
    }
    case 4: {
      const items: Cbor[] = [];
      for (let i = 0; i < len(); i++) {
        const r = readCbor(b, pos, depth + 1);
        items.push(r.value);
        pos = r.next;
      }
      return { value: items, next: pos };
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let i = 0; i < len(); i++) {
        const k = readCbor(b, pos, depth + 1);
        const v = readCbor(b, k.next, depth + 1);
        map.set(k.value, v.value);
        pos = v.next;
      }
      return { value: map, next: pos };
    }
    case 6:
      return readCbor(b, pos, depth + 1);
    default:
      return { value: arg === 20 ? false : arg === 21 ? true : null, next: pos };
  }
}

// ---------------------------------------------------------------- registration

/** The part of a new passkey the treasury needs. */
export interface PasskeyCredential {
  readonly credentialId: Uint8Array;
  /** 65 byte uncompressed P-256 key. */
  readonly publicKey65: Uint8Array;
}

export interface ParsedRegistration extends PasskeyCredential {
  readonly flags: number;
  readonly backupEligible: boolean;
  readonly backedUp: boolean;
  readonly signCount: number;
  /** Hex of the authenticator model id (all zeros when the browser hides it). */
  readonly aaguid: string;
}

/** The verifier stores at most this many bytes of key data per signer. */
export const MAX_KEY_DATA_BYTES = 256;

/** Public key out of a SubjectPublicKeyInfo DER block (what `getPublicKey()` returns). */
export function publicKeyFromSpki(spki: Uint8Array): Uint8Array {
  const key = spki.slice(-65);
  if (spki.length < 65 || key[0] !== 0x04) {
    throw new Error("The public key is not an uncompressed P-256 key");
  }
  return key;
}

/**
 * Read the attestation object a browser returns for a new passkey. Attestation
 * statements are ignored on purpose: the product needs the key and the id, not a
 * statement about the device. Rejects keys that are not P-256 (ES256).
 */
export function parseRegistration(input: {
  readonly attestationObject: Uint8Array;
  readonly rpId: string;
  /** From `getPublicKey()` when the browser offers it; compared with the key in the attestation. */
  readonly spkiPublicKey?: Uint8Array;
}): ParsedRegistration {
  const top = readCbor(input.attestationObject, 0).value;
  if (!(top instanceof Map)) throw new Error("The attestation object is not a map");
  const authData = top.get("authData");
  if (!(authData instanceof Uint8Array))
    throw new Error("The attestation object has no authenticator data");
  if (authData.length < 37) throw new Error("The authenticator data is too short");
  const flags = authData[32] as number;
  if (!equalBytes(authData.slice(0, 32), new Uint8Array(hash(utf8(input.rpId))))) {
    throw new Error("The passkey was made for a different site than this one");
  }
  if ((flags & AUTH_FLAG_UP) === 0) throw new Error("The passkey was made without user presence");
  if ((flags & AUTH_FLAG_UV) === 0) {
    throw new Error("The passkey was made without user verification, which treasuries require");
  }
  if ((flags & AUTH_FLAG_AT) === 0) throw new Error("The authenticator data holds no credential");
  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);
  const aaguid = toHex(authData.slice(37, 53));
  const idLen = new DataView(authData.buffer, authData.byteOffset + 53, 2).getUint16(0, false);
  const idEnd = 55 + idLen;
  if (idLen === 0 || idEnd > authData.length) throw new Error("The credential id is malformed");
  const credentialId = authData.slice(55, idEnd);
  const cose = readCbor(authData, idEnd).value;
  if (!(cose instanceof Map)) throw new Error("The credential key is not a COSE map");
  if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) {
    throw new Error("The passkey is not a P-256 (ES256) key, which treasuries require");
  }
  const x = cose.get(-2);
  const y = cose.get(-3);
  if (
    !(x instanceof Uint8Array) ||
    !(y instanceof Uint8Array) ||
    x.length !== 32 ||
    y.length !== 32
  ) {
    throw new Error("The passkey public key is malformed");
  }
  const publicKey65 = concatBytes(new Uint8Array([4]), x, y);
  if (input.spkiPublicKey && !equalBytes(publicKeyFromSpki(input.spkiPublicKey), publicKey65)) {
    throw new Error("The public key differs between the attestation and the browser");
  }
  if (65 + credentialId.length > MAX_KEY_DATA_BYTES) {
    throw new Error(
      `This passkey's id is ${credentialId.length} bytes, too long for a treasury signer (limit ${MAX_KEY_DATA_BYTES - 65})`,
    );
  }
  return {
    credentialId,
    publicKey65,
    flags,
    backupEligible: (flags & AUTH_FLAG_BE) !== 0,
    backedUp: (flags & AUTH_FLAG_BS) !== 0,
    signCount,
    aaguid,
  };
}

/** Key data of a passkey signer exactly as the account stores it (key then credential id), as hex. */
export const passkeyKeyDataHex = (c: PasskeyCredential): string =>
  toHex(webAuthnKeyData(c.publicKey65, c.credentialId));

// ---------------------------------------------------------------- requests

export interface CreationRequest {
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: Uint8Array; readonly name: string; readonly displayName: string };
  readonly challenge: Uint8Array;
  readonly pubKeyCredParams: readonly { readonly type: "public-key"; readonly alg: -7 }[];
  readonly authenticatorSelection: {
    readonly residentKey: "required";
    readonly requireResidentKey: true;
    readonly userVerification: "required";
  };
  readonly attestation: "none";
  readonly timeout: number;
}

/**
 * Request for a new passkey: a fresh random 16 byte user id so one browser can hold
 * several profiles for the site, a discoverable credential, user verification
 * required and ES256 only (the one curve the verifier supports).
 */
export function creationRequest(params: {
  readonly rpId: string;
  readonly rpName: string;
  readonly name: string;
}): CreationRequest {
  return {
    rp: { id: params.rpId, name: params.rpName },
    user: { id: randomBytes(16), name: params.name, displayName: params.name },
    challenge: randomBytes(32),
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    },
    attestation: "none",
    timeout: 120_000,
  };
}

export interface AssertionRequest {
  readonly challenge: Uint8Array;
  readonly rpId: string;
  readonly userVerification: "required";
  readonly timeout: number;
  /** Absent when the person should pick from the browser's own list of passkeys. */
  readonly allowCredentials?: readonly { readonly type: "public-key"; readonly id: Uint8Array }[];
}

/**
 * Request for an approval. The challenge is the digest of the proposal, derived
 * here after verifying the proposal; there is no way to ask for a signature over
 * a digest that came from anywhere else.
 */
export function assertionRequest(
  proposal: SmartProposal,
  params: { readonly rpId: string; readonly only?: readonly PasskeyCredential[] },
): AssertionRequest {
  signingNetwork(proposal.network);
  const { digest } = verifySmartProposal(proposal);
  return {
    challenge: digest,
    rpId: params.rpId,
    userVerification: "required",
    timeout: 120_000,
    ...(params.only
      ? {
          allowCredentials: params.only.map((c) => ({
            type: "public-key" as const,
            id: c.credentialId,
          })),
        }
      : {}),
  };
}

// ---------------------------------------------------------------- approval

/** What `navigator.credentials.get` returned, as plain bytes. */
export interface AssertionResponse {
  readonly credentialId: Uint8Array;
  /** DER encoded ECDSA signature, as authenticators return it. */
  readonly signature: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly clientDataJson: Uint8Array;
}

/**
 * Turn a browser answer into an approval. Refuses answers from a passkey that is
 * not a signer, from another site, for another digest, or that do not verify; the
 * signature is folded to low S and checked here before it is ever posted.
 */
export async function approvalFromAssertion(
  proposal: SmartProposal,
  signers: readonly PasskeyCredential[],
  verifier: string,
  response: AssertionResponse,
  expect: { readonly rpId: string; readonly origin: string },
): Promise<WebAuthnApproval> {
  signingNetwork(proposal.network);
  const known = signers.find((s) => equalBytes(s.credentialId, response.credentialId));
  if (!known) {
    throw new Error(
      "A passkey answered, but it is not one of this treasury's signers. Nothing was signed; use one of the passkeys registered for it.",
    );
  }
  const signature = normalizeLowS(
    response.signature.length === 64 ? response.signature : derToRawP256(response.signature),
  );
  const assertion = {
    signature,
    authenticatorData: response.authenticatorData,
    clientDataJson: response.clientDataJson,
  };
  const check = await verifyWebAuthnAssertion({
    publicKey65: known.publicKey65,
    digest: verifySmartProposal(proposal).digest,
    assertion,
    expectedRpId: expect.rpId,
    expectedOrigin: expect.origin,
  });
  if (!check.valid) throw new Error(`The passkey answer was refused: ${check.reason ?? "invalid"}`);
  return {
    kind: "webauthn",
    verifier,
    keyData: passkeyKeyDataHex(known),
    signature: toHex(encodeWebAuthnSignature(assertion)),
  };
}
