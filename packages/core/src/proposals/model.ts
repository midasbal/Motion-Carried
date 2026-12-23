import { xdr } from "@stellar/stellar-sdk";
import {
  type Approval,
  approvalSigner,
  type PasskeyOrigins,
  sessionPasskeyProblem,
  verifyApproval,
} from "../accounts/approvals.js";
import { approverName } from "../accounts/approver.js";
import {
  addressCredentials,
  type SmartProposal,
  verifySmartProposal,
} from "../accounts/proposal.js";
import type { RuleView } from "../accounts/rules.js";
import { signerId } from "../accounts/signers.js";
import { fromBase64 } from "../bytes.js";
import {
  type ClassicProposal,
  type ClassicSignature,
  MAX_CLASSIC_LIFETIME_SECONDS,
  parseClassicProposal,
  verifyClassicSignature,
} from "../classic/proposal.js";
import { type NetworkName, networkByName } from "../network.js";
import { containsSecretSeed } from "../text.js";
import { canonicalHash, canonicalJson } from "./canonical.js";

export type ProposalKind = "classic" | "smart";

export type ProposalStatus =
  | "draft"
  | "collecting"
  | "ready"
  | "executing"
  | "executed"
  | "partially-executed"
  | "expired"
  | "invalidated";

export const PROPOSAL_STATUSES: readonly ProposalStatus[] = [
  "draft",
  "collecting",
  "ready",
  "executing",
  "executed",
  "partially-executed",
  "expired",
  "invalidated",
];

/**
 * Where a chunk stands.
 * - pending: nothing is known to have been sent.
 * - submitted: an executor sent a transaction and wrote its hash down before sending; the outcome is
 *   not known yet. Only an executor keeps this state, in its own copy and in its own durable note
 *   (`SentRecord`). A pool never stores it.
 * - failed: the executor's transaction landed and failed. Kept in the executor's own copy with the
 *   reason. A failed smart chunk's authorization is unused, so it can be tried again; a classic
 *   transaction that landed has used its sequence number, so it cannot, and the proposal ends when
 *   it is next revalidated. A pool never stores it.
 * - consumed: the chunk's authorization was used on chain (its nonce is gone) but no transaction has
 *   been verified as the one that ran it. The chunk is NOT shown as paid and no one may send it
 *   again; naming the transaction (a hint the pool verifies) turns it into executed.
 * - executed: a transaction that carries the chunk's authorization and call was read as successful
 *   on chain by whoever recorded it.
 */
export type ChunkState = "pending" | "submitted" | "executed" | "failed" | "consumed";

export type Signable = SmartProposal | ClassicProposal;

export interface Expiry {
  /** Smart proposals expire by ledger, classic ones by the time bound of the transaction. */
  readonly unit: "ledger" | "time";
  /** Ledger sequence or unix seconds. */
  readonly value: number;
}

export interface ChunkRecord {
  readonly index: number;
  readonly signable: Signable;
  readonly state: ChunkState;
  readonly txHash?: string;
  readonly ledger?: number;
  readonly failure?: string;
  /** Unix seconds when the transaction was sent. */
  readonly submittedAt?: number;
  /** Unix seconds after which the sent transaction can no longer land. */
  readonly validUntil?: number;
}

export type ApprovalData =
  | { readonly scheme: "smart"; readonly approval: Approval }
  | { readonly scheme: "classic"; readonly signature: ClassicSignature };

export interface ApprovalRecord {
  readonly chunk: number;
  /** Smart: the signer id (kind, verifier, key bytes). Classic: the G address. */
  readonly signer: string;
  readonly data: ApprovalData;
  readonly createdAt: number;
  /** Ledger at which the approval was added, when known. */
  readonly seenLedger?: number;
  /** Registry id the signer had in each rule used by the chunk when it approved (rule id to id). */
  readonly seenSignerIds?: Readonly<Record<string, number>>;
  /**
   * Set the first time a check finds that this approval did not count (the signer had left).
   * It never clears, so an approval that counts again is always shown as revived.
   * Smart: a ledger. Classic: unix seconds.
   */
  readonly lapsedAt?: number;
}

export interface HistoryEntry {
  readonly at: number;
  readonly from: ProposalStatus;
  readonly to: ProposalStatus;
  readonly event: string;
  readonly note: string;
  /** Short machine code for why, when the change had a reason worth naming. */
  readonly code?: string;
}

/** The spending check recorded when the proposal was created. Amounts are base units as text. */
export interface HeadroomRecord {
  readonly ruleId: number;
  readonly token: string;
  readonly limit: string;
  readonly remaining: string;
  /** What the whole proposal spends under this rule. */
  readonly total: string;
  readonly ledger: number;
}

/** A treasury as a reader needs to name it: which kind it is and its address. A proposal has both, and so does anything that only points at a treasury. */
export interface TreasuryRef {
  readonly kind: ProposalKind;
  readonly treasury: string;
}

export interface Proposal {
  readonly version: 1;
  /** Hex SHA-256 over the canonical form of the immutable part (see `immutablePart`). */
  readonly id: string;
  readonly kind: ProposalKind;
  readonly network: NetworkName;
  readonly treasury: string;
  /** G address that drafted the proposal. A claim, not an authenticated fact. */
  readonly creator: string;
  /** Unix seconds. */
  readonly createdAt: number;
  readonly expiry: Expiry;
  /** Free text from the drafter. Part of the id; never used for decoding. */
  readonly label?: string;
  readonly chunks: readonly ChunkRecord[];
  readonly approvals: readonly ApprovalRecord[];
  readonly status: ProposalStatus;
  readonly history: readonly HistoryEntry[];
  readonly headroom?: readonly HeadroomRecord[];
}

/**
 * What the id covers: everything fixed when the proposal is created, including the label and the
 * creator's recorded spending check, so a relay cannot change either. The spending check is still the
 * creator's claim; every client re-reads the chain before relying on it.
 */
export function immutablePart(
  p: Pick<
    Proposal,
    | "version"
    | "kind"
    | "network"
    | "treasury"
    | "creator"
    | "createdAt"
    | "expiry"
    | "chunks"
    | "label"
    | "headroom"
  >,
): unknown {
  return {
    version: p.version,
    kind: p.kind,
    network: p.network,
    treasury: p.treasury,
    creator: p.creator,
    createdAt: p.createdAt,
    expiry: p.expiry,
    chunks: p.chunks.map((c) => c.signable),
    label: p.label,
    headroom: p.headroom,
  };
}

export const proposalId = (p: Parameters<typeof immutablePart>[0]): string =>
  canonicalHash(immutablePart(p));

export const isSmartChunk = (s: Signable): s is SmartProposal => "accountEntry" in s;
export const isClassicChunk = (s: Signable): s is ClassicProposal => "txXdr" in s;

/** Identity of one signable: the digest every signer approves, or the transaction hash. */
export const signableId = (s: Signable): string => (isSmartChunk(s) ? s.digest : s.txHash);

export const TERMINAL: readonly ProposalStatus[] = ["executed", "expired", "invalidated"];

export const chunksExecuted = (p: Proposal): number =>
  p.chunks.filter((c) => c.state === "executed").length;

export interface NewProposal {
  readonly kind: ProposalKind;
  readonly network: NetworkName;
  readonly creator: string;
  readonly createdAt: number;
  readonly chunks: readonly Signable[];
  readonly label?: string;
  readonly headroom?: readonly HeadroomRecord[];
}

function expiryOf(kind: ProposalKind, chunks: readonly Signable[]): Expiry {
  if (kind === "smart") {
    return {
      unit: "ledger",
      value: Math.min(...chunks.map((c) => (c as SmartProposal).expiryLedger)),
    };
  }
  const times = chunks.map((c) => (c as ClassicProposal).maxTime);
  if (times.some((t) => !(t > 0))) throw new Error("Every classic chunk needs an expiry time");
  return { unit: "time", value: Math.min(...times) };
}

/** A classic transaction can be submitted by anyone who holds its signed pieces until its expiry, so that is capped. */
function refuseLongLife(chunk: ClassicProposal, createdAt: number): void {
  if (chunk.maxTime > createdAt + MAX_CLASSIC_LIFETIME_SECONDS) {
    throw new Error(
      `A classic proposal stays valid for at most ${MAX_CLASSIC_LIFETIME_SECONDS / 86400} days from when it is made: anyone who holds the signed pieces can submit them until then.`,
    );
  }
}

/** Create a proposal in the draft state. Every signable is verified first. */
export function newProposal(input: NewProposal): Proposal {
  if (input.chunks.length === 0) throw new Error("A proposal needs at least one chunk");
  const treasuries = new Set<string>();
  for (const s of input.chunks) {
    if (input.kind === "smart") {
      if (!isSmartChunk(s)) throw new Error("A smart proposal holds smart authorizations only");
      verifySmartProposal(s);
      if (s.network !== input.network) throw new Error("A chunk is for another network");
      treasuries.add(s.account);
    } else {
      if (!isClassicChunk(s)) throw new Error("A classic proposal holds transactions only");
      parseClassicProposal(s, networkByName(input.network).passphrase);
      refuseLongLife(s, input.createdAt);
      treasuries.add(s.account);
    }
  }
  if (treasuries.size !== 1) throw new Error("Every chunk must be for the same treasury");
  const treasury = [...treasuries][0] as string;
  const chunks: ChunkRecord[] = input.chunks.map((signable, index) => ({
    index,
    signable,
    state: "pending",
  }));
  const expiry = expiryOf(input.kind, input.chunks);
  const base = {
    version: 1 as const,
    kind: input.kind,
    network: input.network,
    treasury,
    creator: input.creator,
    createdAt: input.createdAt,
    expiry,
    chunks,
  };
  return {
    ...base,
    id: proposalId({ ...base, label: input.label, headroom: input.headroom }),
    ...(input.label === undefined ? {} : { label: input.label }),
    approvals: [],
    status: "draft",
    history: [],
    ...(input.headroom === undefined ? {} : { headroom: input.headroom }),
  };
}

/**
 * Check a proposal as received from anywhere: the id must be the one its signables give, every
 * signable must verify, and nothing in it may look like a secret key. Throws a plain error.
 */
export function verifyProposal(p: Proposal): void {
  if (p.version !== 1) throw new Error(`Unknown proposal version ${String(p.version)}`);
  if (containsSecretSeed(canonicalJson(p))) {
    throw new Error("This proposal contains something that looks like a secret key and is refused");
  }
  if (!PROPOSAL_STATUSES.includes(p.status)) throw new Error(`Unknown status ${String(p.status)}`);
  if (p.chunks.length === 0) throw new Error("A proposal needs at least one chunk");
  // The name later becomes part of a file name and a message: only the two known names pass.
  const network = networkByName(p.network);
  p.chunks.forEach((c, i) => {
    if (c.index !== i) throw new Error("Chunks are out of order");
    if (p.kind === "smart") {
      if (!isSmartChunk(c.signable))
        throw new Error("A smart proposal holds smart authorizations only");
      verifySmartProposal(c.signable);
      if (c.signable.network !== network.name) throw new Error("A chunk is for another network");
      if (c.signable.account !== p.treasury) throw new Error("A chunk is for another treasury");
    } else {
      if (!isClassicChunk(c.signable))
        throw new Error("A classic proposal holds transactions only");
      parseClassicProposal(c.signable, network.passphrase);
      if (c.signable.account !== p.treasury) throw new Error("A chunk is for another treasury");
      refuseLongLife(c.signable, p.createdAt);
    }
  });
  if (proposalId(p) !== p.id) throw new Error("The id does not match the proposal's contents");
  if (new Set(p.chunks.map((c) => signableId(c.signable))).size !== p.chunks.length) {
    throw new Error("Two chunks are the same transaction or authorization");
  }
  const expected = expiryOf(
    p.kind,
    p.chunks.map((c) => c.signable),
  );
  if (expected.unit !== p.expiry.unit || expected.value !== p.expiry.value) {
    throw new Error("The expiry does not match the chunks");
  }
  for (const a of p.approvals) {
    if (a.chunk < 0 || a.chunk >= p.chunks.length)
      throw new Error("An approval names a missing chunk");
  }
  // A signer approves every chunk that was still open when they approved: all of them, or the last
  // ones when earlier chunks had already run. Never a gap, and never a chunk that had not run
  // while a later one was covered.
  const bySigner = new Map<string, Set<number>>();
  for (const a of p.approvals) {
    const set = bySigner.get(a.signer) ?? new Set<number>();
    if (set.has(a.chunk))
      throw new Error(`The signer ${approverName(a.signer)} approved a chunk twice`);
    set.add(a.chunk);
    bySigner.set(a.signer, set);
  }
  for (const [signer, set] of bySigner) {
    const first = Math.min(...set);
    if (set.size !== p.chunks.length - first) {
      throw new Error(
        `The signer ${signer} approved only some chunks; a session covers every chunk that was still open`,
      );
    }
    if (p.chunks.slice(0, first).some((c) => c.state !== "executed")) {
      throw new Error(
        `The signer ${signer} left out a chunk that had not run; a session covers every chunk that was still open`,
      );
    }
  }
}

/**
 * Check every approval's own signature against its chunk and that it names the signer it is filed
 * under. verifyProposal checks the shape; this checks the cryptography (smart approvals are
 * asynchronous). Throws a plain error naming the approval.
 */
export async function verifyApprovals(
  p: Proposal,
  opts: { readonly passkey?: PasskeyOrigins } = {},
): Promise<void> {
  for (const a of p.approvals) {
    const chunk = p.chunks[a.chunk];
    if (!chunk) throw new Error("An approval names a chunk that does not exist");
    const label = `The approval by ${approverName(a.signer)} on chunk ${a.chunk + 1}`;
    if (a.data.scheme === "smart") {
      if (!isSmartChunk(chunk.signable))
        throw new Error(`${label} is the wrong kind for the chunk`);
      const check = await verifyApproval(
        chunk.signable,
        a.data.approval,
        opts.passkey ? { passkey: opts.passkey } : {},
      );
      if (!check.valid) throw new Error(`${label} does not verify (${check.reason ?? "invalid"})`);
    } else if (a.data.scheme === "classic") {
      if (!isClassicChunk(chunk.signable))
        throw new Error(`${label} is the wrong kind for the chunk`);
      if (!verifyClassicSignature(chunk.signable, a.data.signature)) {
        throw new Error(`${label} does not verify`);
      }
    } else {
      throw new Error(`${label} has an unknown scheme`);
    }
    if (approvalSignerId(a.data) !== a.signer) {
      throw new Error(`${label} names a different signer than the one who signed`);
    }
  }
}

/** The full proposal as canonical text, for storing or sending. */
export const serializeProposal = (p: Proposal): string => canonicalJson(p);

/** Parse and verify a proposal from text. */
export function parseProposal(text: string): Proposal {
  const p = JSON.parse(text) as Proposal;
  verifyProposal(p);
  return p;
}

/**
 * One signer's approvals for every chunk, in chunk order. A chunk that has already executed
 * needs none: it is given as null (a signature given for it anyway is ignored, so a client that
 * signs every chunk still works). Every chunk that has not run needs one.
 */
export interface ApprovalSession {
  readonly signer: string;
  readonly approvals: readonly (ApprovalData | null)[];
}

/** Ledger at which a delegated approval's own signed entry stops being valid, or undefined for other kinds. */
export function delegatedExpiry(a: Approval): number | undefined {
  if (a.kind !== "delegated") return undefined;
  const cred = addressCredentials(xdr.SorobanAuthorizationEntry.fromXDR(fromBase64(a.entry)));
  return cred?.signatureExpirationLedger;
}

/** The signer id an approval stands for. */
export function approvalSignerId(d: ApprovalData): string {
  return d.scheme === "smart" ? signerId(approvalSigner(d.approval)) : d.signature.publicKey;
}

export interface SessionContext {
  /** Unix seconds. */
  readonly now: number;
  readonly ledger?: number;
  /** Current rules, to record each signer's registry id at the time of approving. */
  readonly rules?: readonly RuleView[];
  /** When given, a passkey approval must have been made on one of these sites (see passkeyContextProblem). */
  readonly passkey?: PasskeyOrigins;
}

const OPEN_FOR_APPROVALS: readonly ProposalStatus[] = [
  "collecting",
  "ready",
  "executing",
  "partially-executed",
];

/**
 * Add one signer's complete session. Every approval is verified against its own chunk, the
 * signer must be the same throughout, and a signer cannot approve twice (unless every earlier
 * approval of theirs was a delegate's signed entry that has since lapsed: the ledger is needed to know).
 */
export async function addApprovalSession(
  p: Proposal,
  session: ApprovalSession,
  ctx: SessionContext,
): Promise<Proposal> {
  if (p.status === "draft") throw new Error("Open the proposal for approvals first");
  if (!OPEN_FOR_APPROVALS.includes(p.status)) {
    throw new Error(`A proposal that is ${p.status} takes no more approvals`);
  }
  const wrongSite = ctx.passkey ? sessionPasskeyProblem(session, ctx.passkey) : undefined;
  if (wrongSite) throw new Error(`${wrongSite}.`);
  if (session.approvals.length !== p.chunks.length) {
    throw new Error(
      `This proposal has ${p.chunks.length} chunks and a session lists one entry for each of them, but it holds ${session.approvals.length}`,
    );
  }
  // A delegate's approval is a signed entry that stops being valid at a ledger. Once every approval
  // this signer gave has lapsed they may approve again without withdrawing first; the old records
  // are replaced. Any other earlier approval stands and refuses a second one.
  const earlier = p.approvals.filter((a) => a.signer === session.signer);
  const lapsed =
    earlier.length > 0 &&
    ctx.ledger !== undefined &&
    earlier.every((a) => {
      const end = a.data.scheme === "smart" ? delegatedExpiry(a.data.approval) : undefined;
      return end !== undefined && (ctx.ledger as number) >= end;
    });
  if (earlier.length > 0 && !lapsed) {
    throw new Error(
      `The signer ${approverName(session.signer)} has already approved this proposal`,
    );
  }
  const kept = lapsed ? p.approvals.filter((a) => a.signer !== session.signer) : p.approvals;
  const records: ApprovalRecord[] = [];
  for (let i = 0; i < p.chunks.length; i++) {
    const chunk = p.chunks[i] as ChunkRecord;
    const data = session.approvals[i];
    if (chunk.state === "executed") {
      // Its authorization is spent: nothing to approve. Whatever was given for it is dropped.
      if (data && approvalSignerId(data) !== session.signer) {
        throw new Error("A session must be signed by one signer throughout");
      }
      continue;
    }
    if (!data) {
      throw new Error(`Chunk ${i + 1} has not run yet, so the session needs an approval for it`);
    }
    if (approvalSignerId(data) !== session.signer) {
      throw new Error("A session must be signed by one signer throughout");
    }
    if (data.scheme === "smart") {
      if (!isSmartChunk(chunk.signable))
        throw new Error("A smart approval does not fit a classic chunk");
      const check = await verifyApproval(chunk.signable, data.approval);
      if (!check.valid)
        throw new Error(`Chunk ${i + 1}: ${check.reason ?? "the approval is invalid"}`);
    } else {
      if (!isClassicChunk(chunk.signable))
        throw new Error("A classic signature does not fit a smart chunk");
      if (!verifyClassicSignature(chunk.signable, data.signature)) {
        throw new Error(`Chunk ${i + 1}: the signature does not verify`);
      }
    }
    const seen = seenIds(chunk, data, ctx.rules);
    records.push({
      chunk: i,
      signer: session.signer,
      data,
      createdAt: ctx.now,
      ...(ctx.ledger === undefined ? {} : { seenLedger: ctx.ledger }),
      ...(seen === undefined ? {} : { seenSignerIds: seen }),
    });
  }
  if (records.length === 0)
    throw new Error("Every chunk has already run; there is nothing to approve");
  return { ...p, approvals: [...kept, ...records] };
}

function seenIds(
  chunk: ChunkRecord,
  data: ApprovalData,
  rules: readonly RuleView[] | undefined,
): Record<string, number> | undefined {
  if (data.scheme !== "smart" || !rules || !isSmartChunk(chunk.signable)) return undefined;
  const id = signerId(approvalSigner(data.approval));
  const out: Record<string, number> = {};
  for (const ruleId of new Set(chunk.signable.ruleIds)) {
    const rule = rules.find((r) => r.id === ruleId);
    const at = rule?.signers.findIndex((s) => signerId(s) === id) ?? -1;
    const registry = at >= 0 ? rule?.signerIds?.[at] : undefined;
    if (registry !== undefined) out[String(ruleId)] = registry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
