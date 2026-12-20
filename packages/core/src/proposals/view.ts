import { type DecodedProposal, describeProposal, type TokenUnits } from "../accounts/decode.js";
import { projectRules } from "../accounts/decode-governance.js";
import type { RuleView } from "../accounts/rules.js";
import { type DecodedClassic, describeClassic } from "../classic/decode.js";
import { type ChunkRecord, isClassicChunk, isSmartChunk, type Proposal } from "./model.js";
import {
  type ChunkRevalidation,
  type ClassicState,
  type Revalidation,
  type RevalidationState,
  revalidateProposal,
  type SmartState,
} from "./revalidate.js";

export interface ChunkView {
  readonly index: number;
  readonly state: ChunkRecord["state"];
  readonly txHash?: string;
  readonly ledger?: number;
  readonly failure?: string;
  /** Computed from the signable object on every call; never stored. */
  readonly decode: DecodedProposal | DecodedClassic;
  readonly standing?: ChunkRevalidation;
}

export interface SignerView {
  readonly signer: string;
  /** Chunks this signer approved. */
  readonly chunks: number;
  /** Whether the signer's approvals count right now; absent without live state. */
  readonly counts?: "all" | "some" | "none";
  readonly revived: boolean;
}

/** Everything a screen or a command needs to show a proposal, as plain JSON-safe data. */
export interface ProposalView {
  readonly id: string;
  readonly shortId: string;
  readonly kind: Proposal["kind"];
  readonly status: Proposal["status"];
  readonly treasury: string;
  readonly network: Proposal["network"];
  readonly creator: string;
  readonly createdAt: number;
  readonly label?: string;
  readonly chunks: readonly ChunkView[];
  readonly signers: readonly SignerView[];
  readonly executed: number;
  readonly revalidation?: Revalidation;
  /**
   * Why the proposal is held, when it is: a rule whose end has passed, a spending limit that is used
   * up, a time bound not reached. The approvals are kept and the hold lifts by itself once the cause
   * is gone (a renewed rule, a new period, the time). Absent when nothing holds it or there is no live state.
   */
  readonly holds?: readonly { readonly code: string; readonly message: string }[];
  /**
   * Said when a chunk that has not run follows a chunk that changes the treasury's rules: its
   * standing above is judged against the rules as they are now, because the chunks before it have not run.
   */
  readonly laterChunksNote?: string;
}

/** The findings that hold a proposal: blocks that can clear without a new proposal. */
function holdsOf(rv: Revalidation): { code: string; message: string }[] {
  const seen = new Set<string>();
  const out: { code: string; message: string }[] = [];
  for (const f of [...rv.chunks.flatMap((c) => c.findings), ...rv.findings]) {
    if (f.severity !== "block" || f.permanent || f.code === "unknown-requirement") continue;
    if (f.code === "waiting-for-earlier" || seen.has(`${f.code}:${f.message}`)) continue;
    seen.add(`${f.code}:${f.message}`);
    out.push({ code: f.code, message: f.message });
  }
  return out;
}

const isSmartState = (s: RevalidationState): s is SmartState => "ledger" in s;

/**
 * Build the view of a proposal. With the treasury's live state it also revalidates, and the
 * decode of each chunk uses the live rules, expiry time and spending headroom.
 */
export function inspectProposal(
  p: Proposal,
  state?: RevalidationState,
  units?: TokenUnits,
): ProposalView {
  const revalidation = state ? revalidateProposal(p, state) : undefined;
  // Chunks run in order, so a chunk's governance change is read against the rules as the chunks
  // before it that have not run yet will leave them (lower a threshold, then remove the signer that
  // no longer fits): decoded alone against the live rules, the second would look like a lockout.
  let rulesAhead: readonly RuleView[] | undefined =
    state && isSmartState(state) ? state.rules : undefined;
  const chunks: ChunkView[] = p.chunks.map((c) => {
    const decode = (() => {
      if (isSmartChunk(c.signable)) {
        const ctx = state && isSmartState(state) ? state : undefined;
        const d = describeProposal(
          c.signable,
          units,
          ctx
            ? {
                ledger: ctx.ledger,
                rules: rulesAhead ?? ctx.rules,
                ...(ctx.headroom ? { headroom: ctx.headroom } : {}),
                ...(ctx.wasmHashes ? { wasmHashes: ctx.wasmHashes } : {}),
              }
            : {},
        );
        if (rulesAhead && c.state !== "executed") rulesAhead = projectRules(rulesAhead, d.effects);
        return d;
      }
      if (!isClassicChunk(c.signable)) throw new Error("Unknown chunk");
      const ctx = state && !isSmartState(state) ? (state as ClassicState) : undefined;
      return describeClassic(c.signable, ctx ? { now: ctx.now, account: ctx.account } : {});
    })();
    const standing = revalidation?.chunks[c.index];
    return {
      index: c.index,
      state: c.state,
      ...(c.txHash === undefined ? {} : { txHash: c.txHash }),
      ...(c.ledger === undefined ? {} : { ledger: c.ledger }),
      ...(c.failure === undefined ? {} : { failure: c.failure }),
      decode,
      ...(standing ? { standing } : {}),
    };
  });
  const signers: SignerView[] = [...new Set(p.approvals.map((a) => a.signer))].map((signer) => {
    const mine = p.approvals.map((a, i) => ({ a, i })).filter((x) => x.a.signer === signer);
    const standings = (revalidation?.chunks ?? [])
      .flatMap((c) => c.approvals)
      .filter((s) => s.signer === signer);
    const counting = standings.filter((s) => s.counts).length;
    return {
      signer,
      chunks: mine.length,
      ...(revalidation
        ? {
            counts:
              counting === 0
                ? ("none" as const)
                : counting === standings.length
                  ? ("all" as const)
                  : ("some" as const),
          }
        : {}),
      revived: standings.some((s) => s.revived),
    };
  });
  const changesRules = chunks.some(
    (c, i) =>
      c.state !== "executed" &&
      "effects" in c.decode &&
      c.decode.effects.length > 0 &&
      chunks.some((later) => later.index > i && later.state !== "executed"),
  );
  return {
    id: p.id,
    shortId: p.id.slice(0, 12),
    kind: p.kind,
    status: p.status,
    treasury: p.treasury,
    network: p.network,
    creator: p.creator,
    createdAt: p.createdAt,
    ...(p.label === undefined ? {} : { label: p.label }),
    chunks,
    signers,
    executed: p.chunks.filter((c) => c.state === "executed").length,
    ...(revalidation ? { revalidation } : {}),
    ...(revalidation?.held ? { holds: holdsOf(revalidation) } : {}),
    ...(revalidation && changesRules
      ? {
          laterChunksNote:
            "A chunk that follows a rule change is judged against the rules as they are now, not as the chunks before it will leave them. It is checked again when it is its turn to run.",
        }
      : {}),
  };
}
