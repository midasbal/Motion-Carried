import type { Keypair } from "@stellar/stellar-sdk";
import {
  delegatedApprovalFromSignature,
  delegatePreimage,
  signDelegated,
  signEd25519,
} from "../accounts/approvals.js";
import type { PasskeyCredential } from "../accounts/passkey.js";
import type { SmartProposal } from "../accounts/proposal.js";
import type { RuleView } from "../accounts/rules.js";
import { signerId } from "../accounts/signers.js";
import { toHex } from "../bytes.js";
import { type ClassicProposal, signClassic } from "../classic/proposal.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  type ApprovalData,
  type ApprovalSession,
  approvalSignerId,
  isClassicChunk,
  isSmartChunk,
  type Proposal,
} from "./model.js";
import type { RevalidationState } from "./revalidate.js";

/**
 * The pieces a program needs to collect one signer's approval of every chunk of a proposal, in
 * whatever way that signer signs: a key held here, a wallet, a passkey, or text signed elsewhere.
 * Each ends in an `ApprovalSession` that the pool and the proposal's own checks verify again.
 */

/** One signer's approvals of every chunk, in chunk order (see `ApprovalSession`). */
export function sessionOf(approvals: readonly ApprovalData[]): ApprovalSession {
  const first = approvals[0];
  if (!first) throw new Error("The proposal has no chunks");
  return { signer: approvalSignerId(first), approvals };
}

/** How a key is a signer of a smart treasury's rules. */
export type SmartScheme = "ed25519" | "delegated";

/**
 * One signer's approval of every chunk, with a key held here. Signing recomputes each digest
 * first; none is taken from outside. A classic proposal ignores the scheme.
 */
export async function signSessionWithKey(
  p: Proposal,
  keypair: Keypair,
  scheme: SmartScheme | undefined,
): Promise<ApprovalSession> {
  const approvals: ApprovalData[] = [];
  for (const c of p.chunks) {
    if (p.kind === "classic") {
      approvals.push({
        scheme: "classic",
        signature: signClassic(c.signable as ClassicProposal, keypair),
      });
    } else if (scheme === "delegated") {
      approvals.push({
        scheme: "smart",
        approval: await signDelegated(c.signable as SmartProposal, keypair),
      });
    } else {
      approvals.push({
        scheme: "smart",
        approval: signEd25519(
          c.signable as SmartProposal,
          keypair,
          TESTNET_CONTRACTS.ed25519Verifier,
        ),
      });
    }
  }
  return sessionOf(approvals);
}

// ---------------------------------------------------------------- a delegated G key in a wallet or elsewhere

/** What a wallet signs for one chunk when a delegated G key approves. */
export interface DelegatedExport {
  /** The chunk, counted from zero. */
  readonly chunk: number;
  readonly preimageXdr: string;
  readonly description: string;
}

function smartChunksOf(p: Proposal): readonly SmartProposal[] {
  if (p.kind !== "smart") {
    throw new Error(
      "A delegated signer belongs to a smart treasury; a classic one signs its transactions.",
    );
  }
  return p.chunks.map((c) => {
    if (!isSmartChunk(c.signable)) throw new Error("A smart proposal holds only smart chunks");
    return c.signable;
  });
}

/** The authorization preimage of every chunk, exactly as a wallet's signAuthEntry takes it. */
export function delegatedPreimages(p: Proposal, address: string): DelegatedExport[] {
  return smartChunksOf(p).map((chunk, i) => ({ chunk: i, ...delegatePreimage(chunk, address) }));
}

/**
 * Take in the signatures a wallet (or any tool) made on `delegatedPreimages`, one base64 signature
 * per chunk in order. Each is checked against the delegate's key and the entry it should have
 * signed, and the approval passes the same check every approval does; a bad one is refused in
 * words that name its chunk, and nothing is returned.
 */
export async function intakeDelegatedSignatures(
  p: Proposal,
  address: string,
  signatures: readonly string[],
): Promise<ApprovalSession> {
  const chunks = smartChunksOf(p);
  if (signatures.length !== chunks.length) {
    throw new Error(
      `Give one signature per chunk: this proposal has ${chunks.length} chunk${chunks.length === 1 ? "" : "s"} and ${signatures.length} ${signatures.length === 1 ? "was" : "were"} given.`,
    );
  }
  const approvals: ApprovalData[] = [];
  for (const [i, chunk] of chunks.entries()) {
    try {
      approvals.push({
        scheme: "smart",
        approval: await delegatedApprovalFromSignature(chunk, address, signatures[i] as string),
      });
    } catch (e) {
      throw new Error(`Chunk ${i + 1}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return sessionOf(approvals);
}

// ---------------------------------------------------------------- passkeys

/** A passkey that is a signer of the rules a proposal uses: what a browser is asked for, and the verifier it approves through. */
export interface PasskeySigner extends PasskeyCredential {
  readonly verifier: string;
  /** Hex of the signer's key data: the 65 byte key then the credential id. */
  readonly keyDataHex: string;
}

/** The pinned WebAuthn verifier is the only one a passkey approval is made through. */
export const passkeysOfRules = (rules: readonly RuleView[]): PasskeySigner[] => {
  const found = new Map<string, PasskeySigner>();
  for (const rule of rules) {
    for (const s of rule.signers) {
      if (s.kind !== "external" || s.verifier !== TESTNET_CONTRACTS.webauthnVerifier) continue;
      if (s.keyData.length <= 65 || s.keyData[0] !== 0x04) continue;
      found.set(signerId(s), {
        credentialId: s.keyData.slice(65),
        publicKey65: s.keyData.slice(0, 65),
        verifier: s.verifier,
        keyDataHex: toHex(s.keyData),
      });
    }
  }
  return [...found.values()];
};

/**
 * The passkeys that can approve this proposal: the passkey signers of the rules its chunks use, as
 * the treasury has them now (the state a screen reads). A classic treasury has none.
 */
export function passkeyCredentialsOf(
  state: RevalidationState | undefined,
  p: Proposal,
): PasskeySigner[] {
  if (!state || !("rules" in state)) return [];
  const used = new Set(
    p.chunks.flatMap((c) => (isSmartChunk(c.signable) ? c.signable.ruleIds : [])),
  );
  return passkeysOfRules(state.rules.filter((r) => used.has(r.id)));
}

// ---------------------------------------------------------------- classic, signed in any wallet

/** One classic chunk as text for any wallet to sign. */
export interface ClassicSigningText {
  /** The chunk, counted from zero. */
  readonly chunk: number;
  /** The unsigned transaction (base64 XDR) to sign, unchanged. */
  readonly txXdr: string;
  readonly txHash: string;
  readonly networkPassphrase: string;
}

/**
 * What to sign for each chunk that has not run: the unsigned transactions and the network they are
 * for. The signed results come back through `intakeSignedXdrs`, which refuses any that is not
 * exactly one of these.
 */
export function classicSigningText(p: Proposal): ClassicSigningText[] {
  if (p.kind !== "classic") {
    throw new Error("Only a classic treasury's proposal is signed as transactions.");
  }
  return p.chunks.flatMap((c) =>
    c.state !== "executed" && isClassicChunk(c.signable)
      ? [
          {
            chunk: c.index,
            txXdr: c.signable.txXdr,
            txHash: c.signable.txHash,
            networkPassphrase: c.signable.networkPassphrase,
          },
        ]
      : [],
  );
}
