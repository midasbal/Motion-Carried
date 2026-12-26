/**
 * A signer's attestation of an audit pack: a signed message over the digest of the pack's content.
 * It says one thing, that the holder of that key vouched for exactly this content. It is not a
 * proof of any fact the chain does not hold (names, purposes, reasons), and the time in it is the
 * signer's own word, because nothing here anchors it to the chain.
 *
 * Attestations sit beside the body, outside its digest, so that several signers can add theirs one
 * after another. For the same reason anyone can take one out of a file: a pack without an
 * attestation says nothing about who saw it.
 */
import { StrKey } from "@stellar/stellar-sdk";
import type { PasskeyOrigins } from "../accounts/approvals.js";
import { passkeyFingerprint } from "../accounts/passkey-signer.js";
import { passkeyLabel } from "../accounts/signer-label.js";
import { fromHex } from "../bytes.js";
import { type NetworkName, networkByName } from "../network.js";
import { type TreasuryState, treasurySigner } from "../pool/membership.js";
import { DEFAULT_ALLOWED_ORIGINS } from "../pool/origins.js";
import { checkMessageProof } from "../pool/proof.js";
import { type ActionProof, isPasskeyProof } from "../pool/wire.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { readTreasuryState } from "../proposals/screen.js";
import {
  type AuditBody,
  type AuditDeps,
  type AuditPack,
  type CheckStatus,
  digestOf,
} from "./audit.js";

export const MAX_ATTESTATIONS = 32;

export interface Attestation {
  /** Unix seconds, as the signer wrote them. Part of what is signed. */
  readonly at: number;
  readonly proof: ActionProof;
}

/** The digest of what the pack holds now, worked out again: never the one written in the file. */
export function contentDigest(pack: AuditPack): string {
  const { digest: _written, attestations: _signed, ...body } = pack;
  return digestOf(body as AuditBody);
}

export const attestationMessage = (p: {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly digest: string;
  readonly at: number;
}): string =>
  `Motion Carried: I vouch for audit pack ${p.digest} of ${p.treasury} on ${p.network} at ${p.at}`;

/** The message a signer of this pack's treasury signs to attest it at `at`. */
export const attestationOf = (pack: AuditPack, at: number): string =>
  attestationMessage({
    network: pack.statement.network,
    treasury: pack.statement.treasury,
    digest: contentDigest(pack),
    at,
  });

const keyOf = (proof: ActionProof): string =>
  isPasskeyProof(proof) ? proof.keyData : proof.publicKey;

/** The pack with this attestation added; an earlier one by the same key is replaced. */
export function withAttestation(pack: AuditPack, attestation: Attestation): AuditPack {
  const others = (pack.attestations ?? []).filter(
    (a) => keyOf(a.proof) !== keyOf(attestation.proof),
  );
  if (others.length >= MAX_ATTESTATIONS) {
    throw new Error(`A pack holds at most ${MAX_ATTESTATIONS} attestations.`);
  }
  return { ...pack, attestations: [...others, attestation] };
}

/** Who a proof names: the whole G address, or the passkey by its short fingerprint. */
export function attesterName(proof: ActionProof): string {
  if (!isPasskeyProof(proof)) return proof.publicKey;
  return /^[0-9a-f]+$/.test(proof.keyData) && proof.keyData.length % 2 === 0
    ? passkeyLabel(passkeyFingerprint(fromHex(proof.keyData)))
    : "a passkey";
}

const isStr = (v: unknown): v is string => typeof v === "string";

/** Why a pack's attestation list cannot be read, or undefined when it can. */
export function attestationsProblem(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_ATTESTATIONS) {
    return `its attestations are not a list of at most ${MAX_ATTESTATIONS}`;
  }
  const readable = raw.every((a: unknown) => {
    const { at, proof } = (a ?? {}) as { at?: unknown; proof?: Record<string, unknown> };
    if (!Number.isSafeInteger(at) || typeof proof !== "object" || proof === null) return false;
    return proof.kind === "webauthn"
      ? isStr(proof.verifier) && isStr(proof.keyData) && isStr(proof.signature)
      : isStr(proof.publicKey) &&
          StrKey.isValidEd25519PublicKey(proof.publicKey) &&
          isStr(proof.signature);
  });
  return readable ? undefined : "an attestation in it is malformed";
}

const when = (at: number): string => {
  const d = new Date(at * 1000);
  return Number.isNaN(d.getTime()) ? `${at}` : `${d.toISOString().slice(0, 16)}Z`;
};

/**
 * The signers of the pack's treasury as they are now, read from the chain, or nothing when they
 * cannot be read (a smart treasury on a network whose contracts the product does not know).
 */
export async function signersToday(
  readers: ChainReaders,
  pack: AuditPack,
): Promise<TreasuryState | undefined> {
  const st = pack.statement;
  // The pack names the treasury and nothing it was proposing, so no policy is being installed.
  const read = await readTreasuryState(
    readers,
    networkByName(st.network),
    { kind: st.kind, treasury: st.treasury },
    [],
  );
  return read.state;
}

/**
 * One check for each attestation: that the signature is over this content, and that the key is a
 * signer of the treasury today. A signature that does not fit is a failure. A good signature by a
 * key that is not a signer now cannot be judged: it may have been one then, or never.
 */
export async function checkAttestations(
  pack: AuditPack,
  deps: AuditDeps,
  add: (id: string, status: CheckStatus, text: string) => void,
): Promise<void> {
  const list = pack.attestations ?? [];
  if (list.length === 0) return;
  const origins: PasskeyOrigins = deps.passkey ?? { origins: DEFAULT_ALLOWED_ORIGINS };
  let state: TreasuryState | undefined;
  try {
    state = await deps.treasuryState?.();
  } catch {
    state = undefined;
  }
  for (const a of list) {
    const who = attesterName(a.proof);
    const proof = await checkMessageProof(attestationOf(pack, a.at), a.proof, origins);
    if (!proof.ok) {
      add(
        "attestation",
        "failed",
        `The attestation by ${who} does not fit this pack (${proof.reason}): the content or the attestation was changed after it was signed.`,
      );
      continue;
    }
    if (!state) {
      add(
        "attestation",
        "cannot-check",
        `${who} signed exactly this content, but the treasury's signers could not be read, so whether that key is one of them is not known.`,
      );
      continue;
    }
    if (!treasurySigner(state, a.proof, deps.verifiers)) {
      add(
        "attestation",
        "cannot-check",
        `${who} signed exactly this content but is not a signer of ${pack.statement.treasury} today. It may have been one then, or never; nothing is vouched for.`,
      );
      continue;
    }
    add(
      "attestation",
      "holds",
      `${who}, a signer of the treasury today, vouched for exactly this content and says it was on ${when(a.at)}. This does not show that anything the chain does not hold is true, or when it was really signed.`,
    );
  }
}
