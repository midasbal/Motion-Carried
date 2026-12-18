import { StrKey } from "@stellar/stellar-sdk";
import { signerId } from "../accounts/signers.js";
import { toHex } from "../bytes.js";
import { isSmartChunk, type Signable } from "../proposals/model.js";
import type { ClassicState, SmartState } from "../proposals/revalidate.js";
import type { ProposerProof } from "./wire.js";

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
): string | undefined {
  if (proof.kind === "approval") {
    return signerAllowed(state, chunks, proof.signer) ? proof.signer : undefined;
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
