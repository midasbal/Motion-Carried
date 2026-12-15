import { authorizeEntry, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { networkByName } from "../network.js";
import { signaturePayload } from "./digest.js";
import {
  buildNestedEntry,
  nestedEntryMatches,
  signNestedAsClassicAccount,
  signNestedWithKeypair,
} from "./nested.js";
import {
  addressCredentials,
  rebuildEntry,
  type SmartProposal,
  verifySmartProposal,
} from "./proposal.js";
import {
  delegatedSigner,
  ed25519Signer,
  encodeAuthPayload,
  externalSigner,
  type SignerRef,
  type SignerSignature,
  signerId,
} from "./signers.js";
import {
  decodeWebAuthnSignature,
  verifyWebAuthnAssertion,
  type WebAuthnAssertion,
} from "./webauthn.js";

/** An approval is public data: it is stored in the pool and attached at execution. */
export type Approval = Ed25519Approval | WebAuthnApproval | DelegatedApproval;

export interface Ed25519Approval {
  readonly kind: "ed25519";
  readonly verifier: string;
  /** Hex of the 32 byte public key. */
  readonly publicKey: string;
  /** Hex of the 64 byte signature over the digest. */
  readonly signature: string;
}

export interface WebAuthnApproval {
  readonly kind: "webauthn";
  readonly verifier: string;
  /** Hex of the key data: 65 byte public key followed by the credential id. */
  readonly keyData: string;
  /** Hex of the XDR WebAuthnSigData. */
  readonly signature: string;
}

export interface DelegatedApproval {
  readonly kind: "delegated";
  /** The delegate: a G address, or a classic multisig account used as one signer. */
  readonly address: string;
  /** Base64 XDR of the signed nested entry. */
  readonly entry: string;
}

const keypairFromRaw = (raw: Uint8Array): Keypair =>
  Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(raw)));
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const fromHex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));

export function approvalSigner(a: Approval): SignerRef {
  switch (a.kind) {
    case "ed25519":
      return ed25519Signer(a.verifier, fromHex(a.publicKey));
    case "webauthn":
      return externalSigner(a.verifier, fromHex(a.keyData));
    case "delegated":
      return delegatedSigner(a.address);
  }
}

/**
 * Sign as an Ed25519 external signer. The digest is derived from the proposal
 * here, after verifying it; there is deliberately no function that signs a digest
 * handed in from outside.
 */
export function signEd25519(p: SmartProposal, keypair: Keypair, verifier: string): Ed25519Approval {
  const v = verifySmartProposal(p);
  return {
    kind: "ed25519",
    verifier,
    publicKey: hex(keypair.rawPublicKey()),
    signature: hex(new Uint8Array(keypair.sign(Buffer.from(v.digest)))),
  };
}

export interface DelegateOptions {
  /** Expiry of the nested entry. Defaults to the proposal expiry. */
  readonly expiryLedger?: number;
}

/** Sign as a Delegated G signer: build and sign the nested entry with its own nonce. */
export async function signDelegated(
  p: SmartProposal,
  keypair: Keypair,
  opts: DelegateOptions = {},
): Promise<DelegatedApproval> {
  const v = verifySmartProposal(p);
  const network = networkByName(p.network);
  const expiry = opts.expiryLedger ?? p.expiryLedger;
  const entry = buildNestedEntry({
    delegate: keypair.publicKey(),
    account: p.account,
    preimage: v.preimage,
    expiryLedger: expiry,
  });
  const signed = await signNestedWithKeypair(entry, keypair, expiry, network.passphrase);
  return {
    kind: "delegated",
    address: keypair.publicKey(),
    entry: Buffer.from(signed.toXDR()).toString("base64"),
  };
}

/** Sign as a classic multisig account that is one delegated signer: several of its keys sign together. */
export async function signDelegatedAsClassic(
  p: SmartProposal,
  classicAccount: string,
  keypairs: readonly Keypair[],
  opts: DelegateOptions = {},
): Promise<DelegatedApproval> {
  const v = verifySmartProposal(p);
  const network = networkByName(p.network);
  const expiry = opts.expiryLedger ?? p.expiryLedger;
  const entry = buildNestedEntry({
    delegate: classicAccount,
    account: p.account,
    preimage: v.preimage,
    expiryLedger: expiry,
  });
  const signed = await signNestedAsClassicAccount(
    entry,
    classicAccount,
    keypairs,
    expiry,
    network.passphrase,
  );
  return {
    kind: "delegated",
    address: classicAccount,
    entry: Buffer.from(signed.toXDR()).toString("base64"),
  };
}

export interface ApprovalCheck {
  readonly valid: boolean;
  readonly reason?: string;
}

const bad = (reason: string): ApprovalCheck => ({ valid: false, reason });

/** Pull `{public_key, signature}` pairs out of a G signature value (a vector of maps). */
function readKeySignatures(value: xdr.ScVal): { publicKey: Uint8Array; signature: Uint8Array }[] {
  if (value.type !== "scvVec" || !value.vec) throw new Error("The signature value is not a vector");
  return value.vec.map((item) => {
    if (item.type !== "scvMap" || !item.map) throw new Error("A signature item is not a map");
    let publicKey: Uint8Array | undefined;
    let signature: Uint8Array | undefined;
    for (const kv of item.map) {
      if (kv.key.type !== "scvSymbol" || kv.val.type !== "scvBytes") continue;
      const name = Buffer.from(kv.key.sym.bytes).toString();
      if (name === "public_key") publicKey = kv.val.bytes.value;
      if (name === "signature") signature = kv.val.bytes.value;
    }
    if (!publicKey || !signature) throw new Error("A signature item lacks public_key or signature");
    return { publicKey, signature };
  });
}

/**
 * Check one approval against the proposal without the network. Ed25519 and
 * delegated approvals are verified cryptographically. For a delegate that is a
 * classic multisig account, every signature present is checked, but whether they
 * reach the account's own threshold is decided by the network at execution.
 */
export function verifyApproval(p: SmartProposal, a: Approval): ApprovalCheck {
  const v = verifySmartProposal(p);
  const network = networkByName(p.network);
  if (a.kind === "ed25519") {
    const key = keypairFromRaw(fromHex(a.publicKey));
    return key.verify(Buffer.from(v.digest), Buffer.from(a.signature, "hex"))
      ? { valid: true }
      : bad("The signature does not match the digest");
  }
  if (a.kind === "webauthn") {
    const keyData = fromHex(a.keyData);
    if (keyData.length < 65) return bad("The key data is too short");
    let assertion: WebAuthnAssertion;
    try {
      assertion = decodeWebAuthnSignature(fromHex(a.signature));
    } catch (e) {
      return bad(e instanceof Error ? e.message : "The passkey signature is malformed");
    }
    return verifyWebAuthnAssertion({
      publicKey65: keyData.slice(0, 65),
      digest: v.digest,
      assertion,
    });
  }
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(a.entry, "base64"));
  const expiry = addressCredentials(entry)?.signatureExpirationLedger;
  if (expiry === undefined) return bad("The nested entry has no address credentials");
  if (
    !nestedEntryMatches(entry, {
      delegate: a.address,
      account: p.account,
      preimage: v.preimage,
      expiryLedger: expiry,
    })
  ) {
    return bad("The nested entry does not authorize this account's check for this proposal");
  }
  const cred = addressCredentials(entry);
  if (!cred) return bad("The nested entry has no address credentials");
  let sigs: { publicKey: Uint8Array; signature: Uint8Array }[];
  try {
    sigs = readKeySignatures(cred.signature);
  } catch (e) {
    return bad(e instanceof Error ? e.message : "The nested entry is not signed");
  }
  if (sigs.length === 0) return bad("The nested entry carries no signature");
  const payload = signaturePayload(entry, expiry, network.passphrase);
  for (const s of sigs) {
    const ok = keypairFromRaw(s.publicKey).verify(Buffer.from(payload), Buffer.from(s.signature));
    if (!ok) return bad("A signature in the nested entry does not verify");
  }
  if (
    a.address.startsWith("G") &&
    (sigs.length !== 1 ||
      keypairFromRaw((sigs[0] as { publicKey: Uint8Array }).publicKey).publicKey() !== a.address)
  ) {
    return bad("A G address delegate must sign with its own key");
  }
  return { valid: true };
}

/**
 * Account entry (signed with the AuthPayload) plus one nested entry per delegated
 * approval. Throws if two approvals belong to the same signer or any approval is invalid.
 */
export async function assembleAuthEntries(
  p: SmartProposal,
  approvals: readonly Approval[],
): Promise<xdr.SorobanAuthorizationEntry[]> {
  const network = networkByName(p.network);
  const seen = new Set<string>();
  const sigs: SignerSignature[] = [];
  const nested: xdr.SorobanAuthorizationEntry[] = [];
  for (const a of approvals) {
    const check = verifyApproval(p, a);
    if (!check.valid) throw new Error(`Approval refused: ${check.reason ?? "invalid"}`);
    const signer = approvalSigner(a);
    const id = signerId(signer);
    if (seen.has(id)) throw new Error(`The signer ${id} approved twice`);
    seen.add(id);
    if (a.kind === "delegated") {
      sigs.push({ signer, signature: new Uint8Array(0) });
      nested.push(xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(a.entry, "base64")));
    } else {
      sigs.push({ signer, signature: fromHex(a.signature) });
    }
  }
  const unsigned = parseAccountEntryFor(p);
  const payload = encodeAuthPayload(p.ruleIds, sigs);
  const account = await authorizeEntry(
    unsigned,
    async () => ({ signatureScVal: payload, address: p.account }),
    p.expiryLedger,
    network.passphrase,
    p.account,
  );
  return [account, ...nested];
}

function parseAccountEntryFor(p: SmartProposal): xdr.SorobanAuthorizationEntry {
  return rebuildEntry(
    xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(p.accountEntry, "base64")),
    {},
  );
}
