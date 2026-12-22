import { StrKey } from "@stellar/stellar-sdk";
import { signerId } from "../accounts/signers.js";
import { toHex } from "../bytes.js";
import { isSmartChunk, type Signable } from "../proposals/model.js";
import type { ClassicState, SmartState } from "../proposals/revalidate.js";
import { passkeyProofId } from "./proof.js";
import { type ActionProof, isPasskeyProof, type ProposerProof } from "./wire.js";

export type TreasuryState = SmartState | ClassicState;

const isSmart = (s: TreasuryState): s is SmartState => "ledger" in s;

/**
 * Whether a signer may approve these chunks right now. Smart: the signer must be in every rule
 * any chunk uses (the same conservative reading the revalidation applies). Classic: the signer
 * must be a key of the account with weight above zero.
 */
export function signerAllowed(
  state: TreasuryState,
  chunks: readonly Signable[],
  signer: string,
): boolean {
  if (!isSmart(state)) {
    return state.account.signers.some((s) => s.key === signer && s.weight > 0);
  }
  for (const c of chunks) {
    if (!isSmartChunk(c)) return false;
    for (const ruleId of new Set(c.ruleIds)) {
      const rule = state.rules.find((r) => r.id === ruleId);
      if (!rule?.signers.some((s) => signerId(s) === signer)) return false;
    }
  }
  return true;
}

/**
 * The signer id a proposer proof stands for, when that signer is a current signer of the
 * treasury; undefined when it is not. An Ed25519 key can be a signer in three ways: a classic
 * account key, a Delegated G signer, or the key data of an External signer on a known Ed25519
 * verifier (a verifier outside the list could give 32 byte keys any meaning, so it never matches).
 */
export function proofSigner(
  state: TreasuryState,
  chunks: readonly Signable[],
  proof: ProposerProof,
  ed25519Verifiers: readonly string[],
  /** The WebAuthn verifiers the service knows: a passkey proof by any other verifier never matches. */
  webauthnVerifiers: readonly string[] = [],
): string | undefined {
  if (proof.kind === "approval") {
    return signerAllowed(state, chunks, proof.signer) ? proof.signer : undefined;
  }
  if (proof.kind === "webauthn") {
    if (!isSmart(state) || !webauthnVerifiers.includes(proof.verifier)) return undefined;
    const id = passkeyProofId(proof);
    return signerAllowed(state, chunks, id) ? id : undefined;
  }
  if (!isSmart(state))
    return signerAllowed(state, chunks, proof.publicKey) ? proof.publicKey : undefined;
  const raw = StrKey.decodeEd25519PublicKey(proof.publicKey);
  const candidates = [
    `delegated:${proof.publicKey}`,
    ...ed25519Verifiers.map((v) => `external:${v}:${toHex(raw)}`),
  ];
  return candidates.find((id) => signerAllowed(state, chunks, id));
}

/**
 * The signer id a cancel, withdraw or webhook proof stands for, when that signer belongs to the
 * treasury at all: any signer of any rule that has not expired (smart), or a key with weight
 * (classic). A passkey is a signer only on a smart account, through a verifier the pool knows.
 */
export function treasurySigner(
  state: TreasuryState,
  proof: ActionProof,
  verifiers: { readonly ed25519: readonly string[]; readonly webauthn: readonly string[] },
): string | undefined {
  if (!isSmart(state)) {
    if (isPasskeyProof(proof)) return undefined;
    return state.account.signers.some((s) => s.key === proof.publicKey && s.weight > 0)
      ? proof.publicKey
      : undefined;
  }
  const live = state.rules.filter((r) => r.validUntil === null || r.validUntil >= state.ledger);
  const has = (id: string): boolean => live.some((r) => r.signers.some((s) => signerId(s) === id));
  if (isPasskeyProof(proof)) {
    if (!verifiers.webauthn.includes(proof.verifier)) return undefined;
    const id = `external:${proof.verifier}:${proof.keyData}`;
    return has(id) ? id : undefined;
  }
  const raw = toHex(StrKey.decodeEd25519PublicKey(proof.publicKey));
  return [
    `delegated:${proof.publicKey}`,
    ...verifiers.ed25519.map((v) => `external:${v}:${raw}`),
  ].find(has);
}

/**
 * Whether a signer id (as `treasurySigner` returns it) still belongs to the treasury: any signer of
 * any rule that has not expired (smart), or a key with weight (classic). Used to re-check who issued
 * a read token without that person's proof.
 */
export function isTreasurySignerId(state: TreasuryState, id: string): boolean {
  if (!isSmart(state)) return state.account.signers.some((s) => s.key === id && s.weight > 0);
  return state.rules
    .filter((r) => r.validUntil === null || r.validUntil >= state.ledger)
    .some((r) => r.signers.some((s) => signerId(s) === id));
}
