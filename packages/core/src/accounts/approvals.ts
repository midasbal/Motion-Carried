import {
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  Keypair,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { fromBase64, fromHex, fromUtf8, toHex } from "../bytes.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import { networkByName, signingNetwork } from "../network.js";
import { compareBytes } from "../scval.js";
import { sha256, signaturePayload } from "./digest.js";
import {
  buildNestedEntry,
  derivedNonce,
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
  Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(raw));
const hex = toHex;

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
  signingNetwork(p.network);
  const v = verifySmartProposal(p);
  return {
    kind: "ed25519",
    verifier,
    publicKey: hex(keypair.rawPublicKey()),
    signature: hex(keypair.sign(v.digest)),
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
  const network = signingNetwork(p.network);
  const v = verifySmartProposal(p);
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
    entry: signed.toXDR("base64"),
  };
}

/** Sign as a classic multisig account that is one delegated signer: several of its keys sign together. */
export async function signDelegatedAsClassic(
  p: SmartProposal,
  classicAccount: string,
  keypairs: readonly Keypair[],
  opts: DelegateOptions = {},
): Promise<DelegatedApproval> {
  const network = signingNetwork(p.network);
  const v = verifySmartProposal(p);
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
    entry: signed.toXDR("base64"),
  };
}

/**
 * What a wallet extension gives back for an authorization entry: the signature
 * over the SHA-256 of the preimage it was shown, and the address that signed.
 */
export interface WalletSignature {
  readonly signature: Uint8Array;
  readonly signerAddress: string;
}

/** Ask a wallet to sign a preimage, given as base64 XDR. It is the wallet's only view of what is approved. */
export type WalletAuthEntrySigner = (preimageXdr: string) => Promise<WalletSignature>;

/**
 * The entry a delegate signs when the key lives somewhere else (a wallet, another device): its
 * nonce is derived (see `derivedNonce`) so the same entry is rebuilt whenever it is needed.
 */
function delegateEntry(
  p: SmartProposal,
  delegate: string,
  expiryLedger: number,
): xdr.SorobanAuthorizationEntry {
  const v = verifySmartProposal(p);
  return buildNestedEntry({
    delegate,
    account: p.account,
    preimage: v.preimage,
    expiryLedger,
    nonce: derivedNonce(v.digest, delegate),
  });
}

/** What a wallet is shown to approve one chunk as a delegate: the exact preimage, and what it is for in a line. */
export interface DelegatePreimage {
  /** Base64 XDR of the authorization preimage, the text a wallet's signAuthEntry takes. */
  readonly preimageXdr: string;
  readonly description: string;
}

export function delegatePreimage(
  p: SmartProposal,
  delegate: string,
  opts: DelegateOptions = {},
): DelegatePreimage {
  const network = signingNetwork(p.network);
  const expiry = opts.expiryLedger ?? p.expiryLedger;
  const preimage = buildAuthorizationEntryPreimage(
    delegateEntry(p, delegate, expiry),
    expiry,
    network.passphrase,
  );
  return {
    preimageXdr: preimage.toXDR("base64"),
    description: `Approve a payout of treasury ${p.account} as ${delegate} (valid until ledger ${expiry})`,
  };
}

/**
 * Sign as a Delegated G signer whose key lives in a wallet. The nested entry is built
 * here, the wallet signs its preimage, and the answer is checked against the
 * delegate's own public key before it is accepted, so a wallet that signed with
 * another account or returned the wrong bytes is caught here and not on chain.
 */
export async function signDelegatedWithWallet(
  p: SmartProposal,
  delegate: string,
  wallet: WalletAuthEntrySigner,
  opts: DelegateOptions = {},
): Promise<DelegatedApproval> {
  const network = signingNetwork(p.network);
  const expiry = opts.expiryLedger ?? p.expiryLedger;
  const signed = await authorizeEntry(
    delegateEntry(p, delegate, expiry),
    async (preimage, payload) => {
      const answer = await wallet(preimage.toXDR("base64"));
      if (answer.signerAddress !== delegate) {
        throw new Error(
          `The wallet signed with ${answer.signerAddress}, not with ${delegate}. Switch the wallet to the delegate account.`,
        );
      }
      if (!Keypair.fromPublicKey(delegate).verify(payload, answer.signature)) {
        throw new Error(
          "The wallet's signature does not verify against the entry it was asked to sign",
        );
      }
      return answer.signature;
    },
    expiry,
    network.passphrase,
    delegate,
  );
  return { kind: "delegated", address: delegate, entry: signed.toXDR("base64") };
}

/**
 * The approval a delegate's signature makes when it was made elsewhere on the preimage
 * `delegatePreimage` gave: the entry is rebuilt, the signature (base64, 64 bytes, the shape a
 * wallet's signAuthEntry returns) is checked against the delegate's key and that entry, and the
 * whole approval passes the same check every approval does.
 */
export async function delegatedApprovalFromSignature(
  p: SmartProposal,
  delegate: string,
  signature: string,
  opts: DelegateOptions = {},
): Promise<DelegatedApproval> {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(signature.trim());
  } catch {
    throw new Error("That is not a base64 signature.");
  }
  if (bytes.length !== 64) {
    throw new Error(`A signature is 64 bytes; this one is ${bytes.length}.`);
  }
  const approval = await signDelegatedWithWallet(
    p,
    delegate,
    async () => ({
      signature: bytes,
      signerAddress: delegate,
    }),
    opts,
  );
  const check = await verifyApproval(p, approval);
  if (!check.valid) throw new Error(check.reason ?? "The approval is invalid");
  return approval;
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
      const name = fromUtf8(kv.key.sym.bytes);
      if (name === "public_key") publicKey = kv.val.bytes.value;
      if (name === "signature") signature = kv.val.bytes.value;
    }
    if (!publicKey || !signature) throw new Error("A signature item lacks public_key or signature");
    return { publicKey, signature };
  });
}

/**
 * The sites a passkey approval may have been made on: the origins the product's web app is served
 * from. A passkey is bound to one site by the authenticator itself, and the chain's verifier does
 * not look at which; a verifier that knows the product's origins can. The relying party id is the
 * host of the origin, which is how the web app asks for it.
 */
export interface PasskeyOrigins {
  readonly origins: readonly string[];
}

/** Why a passkey approval's own origin or relying party id is not one of `where`, or undefined when it is. */
export function passkeyContextProblem(a: Approval, where: PasskeyOrigins): string | undefined {
  if (a.kind !== "webauthn") return undefined;
  let assertion: WebAuthnAssertion;
  try {
    assertion = decodeWebAuthnSignature(fromHex(a.signature));
  } catch (e) {
    return e instanceof Error ? e.message : "The passkey signature is malformed";
  }
  let origin: unknown;
  try {
    origin = (JSON.parse(fromUtf8(assertion.clientDataJson)) as { origin?: unknown }).origin;
  } catch {
    return "The passkey's client data is not valid JSON";
  }
  if (typeof origin !== "string" || !where.origins.includes(origin)) {
    return `The passkey approval was made on ${typeof origin === "string" ? origin : "an unknown site"}, which is not one of the sites this service accepts passkey approvals from`;
  }
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return "The passkey approval's origin is not a web address";
  }
  const expected = sha256(new TextEncoder().encode(host));
  if (
    assertion.authenticatorData.length < 32 ||
    compareBytes(assertion.authenticatorData.slice(0, 32), expected) !== 0
  ) {
    return `The passkey approval's relying party id is not ${host}, the host of the site it says it was made on`;
  }
  return undefined;
}

/**
 * The first reason an approval session holds a passkey approval made for another site than the
 * given ones, or undefined. A service that takes approvals from the web app (the pool) calls this
 * before it stores them; the signatures themselves are verified separately.
 */
export function sessionPasskeyProblem(
  session: {
    readonly approvals: readonly ({
      readonly scheme: string;
      readonly approval?: Approval;
    } | null)[];
  },
  where: PasskeyOrigins,
): string | undefined {
  for (const a of session.approvals) {
    if (a?.scheme === "smart" && a.approval) {
      const problem = passkeyContextProblem(a.approval, where);
      if (problem) return problem;
    }
  }
  return undefined;
}

export interface VerifyOptions {
  /** When given, a passkey approval must have been made on one of these sites. */
  readonly passkey?: PasskeyOrigins;
  /**
   * The classic account record (as Horizon returns it) of a delegate that is a G
   * account. With it, a classic multisig delegate is also checked for membership
   * and weight: every key must be a signer of the account, and the weights must
   * reach the account's MEDIUM threshold. Without it only the cryptography is
   * checked and the threshold is left to the enforcing simulation.
   */
  readonly classicAccount?: ClassicAccountInfo;
}

/**
 * Check one approval against the proposal without the network. Ed25519, passkey
 * and delegated approvals are verified cryptographically.
 *
 * A delegate that is a G address signs in one of two ways. A plain key signs with
 * exactly one signature whose key is the address itself. Anything else is a
 * classic multisig account: its signature value is a vector of
 * `{public_key, signature}` maps, and EACH signature is verified here against its
 * own key and the entry's signature payload. Empty vectors, duplicate keys,
 * unsorted keys (the host requires strictly ascending keys) and keys that are not
 * 32 byte Ed25519 keys are refused.
 *
 * Threshold of a classic multisig delegate: the host checks the collected weights
 * against the account's MEDIUM threshold, observed on testnet with thresholds
 * (low 1, medium 2, high 3): one weight 1 key is refused, two keys are accepted.
 * When the caller passes `classicAccount` this function applies the same rule
 * (keys must be signers of the account, weights sum to at least medium). Without
 * it, whether the keys reach the threshold is decided by the network at
 * execution, which the enforcing simulation reports before anything is submitted.
 */
export async function verifyApproval(
  p: SmartProposal,
  a: Approval,
  opts: VerifyOptions = {},
): Promise<ApprovalCheck> {
  const v = verifySmartProposal(p);
  const network = networkByName(p.network);
  if (a.kind === "ed25519") {
    const raw = fromHex(a.publicKey);
    const sig = fromHex(a.signature);
    if (raw.length !== 32 || sig.length !== 64)
      return bad("The key or signature has the wrong size");
    return keypairFromRaw(raw).verify(v.digest, sig)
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
    const wrongSite = opts.passkey ? passkeyContextProblem(a, opts.passkey) : undefined;
    if (wrongSite) return bad(wrongSite);
    return await verifyWebAuthnAssertion({
      publicKey65: keyData.slice(0, 65),
      digest: v.digest,
      assertion,
    });
  }
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(fromBase64(a.entry));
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
  const seen = new Set<string>();
  let previous: Uint8Array | undefined;
  for (const s of sigs) {
    if (s.publicKey.length !== 32 || s.signature.length !== 64) {
      return bad("A signature in the nested entry has a key or signature of the wrong size");
    }
    const keyId = toHex(s.publicKey);
    if (seen.has(keyId)) return bad("The same key signed the nested entry twice");
    seen.add(keyId);
    if (previous && compareBytes(previous, s.publicKey) >= 0) {
      return bad("The keys in the nested entry are not in ascending order");
    }
    previous = s.publicKey;
    if (!keypairFromRaw(s.publicKey).verify(payload, s.signature)) {
      return bad("A signature in the nested entry does not verify");
    }
  }
  if (!a.address.startsWith("G")) return { valid: true };
  const first = sigs[0] as { publicKey: Uint8Array };
  const plainKey = sigs.length === 1 && keypairFromRaw(first.publicKey).publicKey() === a.address;
  if (plainKey) return { valid: true };
  // A classic multisig delegate: the account's own signers and thresholds decide.
  const account = opts.classicAccount;
  if (!account) return { valid: true };
  if (account.id !== a.address) return bad("The classic account record is for another account");
  let weight = 0;
  for (const s of sigs) {
    const key = keypairFromRaw(s.publicKey).publicKey();
    const signer = account.signers.find((x) => x.key === key && x.type === "ed25519_public_key");
    if (!signer) return bad(`The key ${key} is not a signer of ${a.address}`);
    weight += signer.weight;
  }
  if (weight < account.thresholds.medium) {
    return bad(
      `The keys carry a weight of ${weight}, below the medium threshold of ${account.thresholds.medium} that ${a.address} needs`,
    );
  }
  return { valid: true };
}

/**
 * For a delegated approval of a classic account (a G address), whether the keys that signed reach
 * that account's MEDIUM threshold as of the given account record. Returns a plain sentence when
 * they do not, and undefined when they do or when the approval is not a classic multisig delegate.
 * Used at revalidation, where the account may have changed since the approval was made.
 */
export function classicDelegateShortfall(
  a: DelegatedApproval,
  account: ClassicAccountInfo,
): string | undefined {
  if (!a.address.startsWith("G")) return undefined;
  if (account.id !== a.address) return "The classic account record is for another account";
  let sigs: { publicKey: Uint8Array; signature: Uint8Array }[];
  try {
    const cred = addressCredentials(xdr.SorobanAuthorizationEntry.fromXDR(fromBase64(a.entry)));
    if (!cred) return undefined;
    sigs = readKeySignatures(cred.signature);
  } catch {
    return undefined;
  }
  let weight = 0;
  for (const s of sigs) {
    const key = keypairFromRaw(s.publicKey).publicKey();
    const signer = account.signers.find((x) => x.key === key && x.type === "ed25519_public_key");
    if (!signer) return `The key ${key} is no longer a signer of ${a.address}`;
    weight += signer.weight;
  }
  if (weight < account.thresholds.medium) {
    return `The keys carry a weight of ${weight}, below the medium threshold of ${account.thresholds.medium} that ${a.address} needs now`;
  }
  return undefined;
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
    const check = await verifyApproval(p, a);
    if (!check.valid) throw new Error(`Approval refused: ${check.reason ?? "invalid"}`);
    const signer = approvalSigner(a);
    const id = signerId(signer);
    if (seen.has(id)) throw new Error(`The signer ${id} approved twice`);
    seen.add(id);
    if (a.kind === "delegated") {
      sigs.push({ signer, signature: new Uint8Array(0) });
      nested.push(xdr.SorobanAuthorizationEntry.fromXDR(fromBase64(a.entry)));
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
  return rebuildEntry(xdr.SorobanAuthorizationEntry.fromXDR(fromBase64(p.accountEntry)), {});
}
