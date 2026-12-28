// Fixed data for the tests: a recorded testnet authorization entry (public) and fixed chain
// readings. Nothing here runs in the product; the live script uses the real chain.
import {
  type ApprovalData,
  type ChunkConfirmation,
  type ChunkRecord,
  type ClassicState,
  classicPaymentOperations,
  createClassicProposal,
  draftOf,
  ed25519Signer,
  type NetworkConfig,
  newProposal,
  type Proposal,
  type ProposalDraft,
  type ProposalKind,
  type RuleView,
  type SmartProposal,
  type SmartState,
  signClassic,
  signEd25519,
  signProposer,
  TESTNET,
  TESTNET_CONTRACTS,
  type TreasuryState,
  toHex,
} from "@motion-carried/core";
import { proposalFromFixture } from "@motion-carried/core/fixtures";
import { Keypair } from "@stellar/stellar-sdk";
import type { PoolChain } from "../chain.js";

// biome-ignore lint/suspicious/noExplicitAny: the tests read arbitrary JSON answers
export type Loose = any;

export const T0 = 1_800_000_000;

/** A chain with fixed readings that tests can change. */
export class FixedChain implements PoolChain {
  readonly network: NetworkConfig = TESTNET;
  readonly ed25519Verifiers = [TESTNET_CONTRACTS.ed25519Verifier];
  readonly webauthnVerifiers = [TESTNET_CONTRACTS.webauthnVerifier];
  ledgerNow: number;
  smart: SmartState;
  classic: ClassicState;
  readonly outcomes = new Map<string, ChunkConfirmation>();
  /** Digests of smart chunks whose authorization has been used on chain. */
  readonly used = new Set<string>();
  /** Hashes the pool was asked to look up, in order. */
  readonly lookups: string[] = [];
  failReads = false;
  /** Set by a test to say the chain would answer `state` from what it holds. */
  cached?: (kind: ProposalKind, treasury: string) => boolean;
  /** Accounts whose own key no longer signs for them (a wallet signer that dropped its master key). */
  readonly droppedMasterKeys = new Set<string>();

  constructor(smart: SmartState, classic: ClassicState) {
    this.smart = smart;
    this.classic = classic;
    this.ledgerNow = smart.ledger;
  }

  async ledger(): Promise<number> {
    if (this.failReads) throw new TypeError("fetch failed");
    return this.ledgerNow;
  }

  /** The oldest ledger this fake chain still holds. */
  oldest = 1;

  async oldestLedger(): Promise<number> {
    if (this.failReads) throw new TypeError("fetch failed");
    return this.oldest;
  }

  async state(kind: ProposalKind, _treasury: string): Promise<TreasuryState> {
    if (this.failReads) throw new TypeError("fetch failed");
    return kind === "smart" ? { ...this.smart, ledger: this.ledgerNow } : this.classic;
  }

  async masterKeyCanSign(account: string): Promise<boolean> {
    if (this.failReads) throw new TypeError("fetch failed");
    return !this.droppedMasterKeys.has(account);
  }

  async confirm(_chunk: ChunkRecord, txHash: string): Promise<ChunkConfirmation> {
    this.lookups.push(txHash);
    if (this.failReads) throw new TypeError("fetch failed");
    return this.outcomes.get(txHash) ?? { state: "pending" };
  }

  /** How many reads of nonces were made: one per proposal when the pool asks for all its chunks together. */
  nonceBatches = 0;
  nonceSingles = 0;

  async nonceUsed(chunk: ChunkRecord): Promise<boolean> {
    if (this.failReads) throw new TypeError("fetch failed");
    this.nonceSingles += 1;
    return this.used.has((chunk.signable as { digest?: string }).digest ?? "");
  }

  async nonceStates(chunks: readonly ChunkRecord[]): Promise<boolean[]> {
    if (this.failReads) throw new TypeError("fetch failed");
    this.nonceBatches += 1;
    return chunks.map((c) => this.used.has((c.signable as { digest?: string }).digest ?? ""));
  }

  /** Hashes the fake chain can find by themselves, by chunk digest (tests that exercise discovery). */
  readonly found = new Map<string, string>();

  async findExecution(chunk: ChunkRecord): Promise<string | undefined> {
    if (this.failReads) throw new TypeError("fetch failed");
    return this.found.get((chunk.signable as { digest?: string }).digest ?? "");
  }
}

export interface World {
  readonly chain: FixedChain;
  readonly keys: readonly Keypair[];
  readonly outsider: Keypair;
  readonly smartChunk: SmartProposal;
  readonly classicAccount: Keypair;
  readonly verifier: string;
  signerIdOf(k: Keypair): string;
  /** A smart proposal drafted by `keys[0]`; vary `at` to get distinct ids. */
  smartDraft(at?: number): { proposal: Proposal; draft: ProposalDraft };
  classicDraft(at?: number): { proposal: Proposal; draft: ProposalDraft };
  smartSession(p: Proposal, k: Keypair): { signer: string; approvals: ApprovalData[] };
  classicSession(p: Proposal, k: Keypair): { signer: string; approvals: ApprovalData[] };
  proof(p: Proposal, k: Keypair): ReturnType<typeof signProposer>;
}

export function makeWorld(): World {
  const { proposal: smartChunk } = proposalFromFixture("varial-test-b.json");
  const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
  const outsider = Keypair.random();
  const classicAccount = Keypair.random();
  const verifier = TESTNET_CONTRACTS.ed25519Verifier;
  const signerIdOf = (k: Keypair): string => `external:${verifier}:${toHex(k.rawPublicKey())}`;
  const rule: RuleView = {
    id: 0,
    name: "multisig",
    scope: { kind: "default" },
    validUntil: null,
    signers: keys.map((k) => ed25519Signer(verifier, k.rawPublicKey())),
    signerIds: keys.map((_, i) => i),
    policies: [{ address: TESTNET_CONTRACTS.thresholdPolicy, kind: "threshold", threshold: 2 }],
  };
  const smart: SmartState = {
    ledger: smartChunk.expiryLedger - 5000,
    wasmHash: smartChunk.wasmHash,
    rules: [rule],
    headroom: {},
  };
  const classic: ClassicState = {
    now: T0,
    account: {
      id: classicAccount.publicKey(),
      sequence: "1000",
      signers: [
        { key: classicAccount.publicKey(), weight: 1, type: "ed25519_public_key" },
        ...keys
          .slice(0, 2)
          .map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      ],
      thresholds: { low: 1, medium: 2, high: 2 },
    },
  };
  const chain = new FixedChain(smart, classic);
  const smartDraft = (at = T0): { proposal: Proposal; draft: ProposalDraft } => {
    const proposal = newProposal({
      kind: "smart",
      network: "testnet",
      creator: keys[0]?.publicKey() ?? "",
      createdAt: at,
      chunks: [smartChunk],
      label: "test payout",
    });
    return { proposal, draft: draftOf(proposal) };
  };
  const classicDraft = (at = T0): { proposal: Proposal; draft: ProposalDraft } => {
    const proposal = createClassicProposal({
      account: classicAccount.publicKey(),
      creator: keys[0]?.publicKey() ?? "",
      accountSequence: "1000",
      groups: [classicPaymentOperations([{ to: Keypair.random().publicKey(), amount: "5" }])],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: at,
    });
    return { proposal, draft: draftOf(proposal) };
  };
  return {
    chain,
    keys,
    outsider,
    smartChunk,
    classicAccount,
    verifier,
    signerIdOf,
    smartDraft,
    classicDraft,
    smartSession: (p, k) => ({
      signer: signerIdOf(k),
      approvals: p.chunks.map((c) => ({
        scheme: "smart" as const,
        approval: signEd25519(c.signable as SmartProposal, k, verifier),
      })),
    }),
    classicSession: (p, k) => ({
      signer: k.publicKey(),
      approvals: p.chunks.map((c) => ({
        scheme: "classic" as const,
        signature: signClassic(c.signable as Parameters<typeof signClassic>[0], k),
      })),
    }),
    proof: (p, k) => signProposer(p, k),
  };
}
