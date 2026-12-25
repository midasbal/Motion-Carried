import { StrKey } from "@stellar/stellar-sdk";
import { type DecodedProposal, describeProposal, type TokenUnits } from "../accounts/decode.js";
import { projectRules } from "../accounts/decode-governance.js";
import { outOfOrderRisks } from "../accounts/order-safety.js";
import { pinnedContract } from "../accounts/registry.js";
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
  /** How their approvals of chunks that have run figured in the transactions that ran them. */
  readonly ran?: string;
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
 * The ways of signing the treasury's signers can use. A delegated G account signs in a wallet or
 * with its key file, a passkey in the browser's dialog, any other key with a signer tool.
 */
function walletsOf(rules: readonly RuleView[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of rules.flatMap((r) => r.signers)) {
    if (s.kind === "delegated") {
      if (StrKey.isValidEd25519PublicKey(s.address)) out.add("varial").add("key-tool");
    } else if (pinnedContract(s.verifier)?.name === "WebAuthn verifier") {
      out.add("passkey");
    } else {
      out.add("key-tool");
    }
  }
  return out;
}

/**
 * For each signer of a proposal, the chunks whose transaction was read and, of those, the ones that
 * carried their approval.
 */
export type CarriedApprovers = ReadonlyMap<
  string,
  { readonly read: ReadonlySet<number>; readonly carried: ReadonlySet<number> }
>;

/** What happened to one signer's approvals of the chunks that have run. */
function ranText(
  p: Proposal,
  mine: Proposal["approvals"],
  found: { read: ReadonlySet<number>; carried: ReadonlySet<number> } | undefined,
): string | undefined {
  const ran = mine.filter((a) => p.chunks[a.chunk]?.state === "executed").map((a) => a.chunk);
  if (ran.length === 0) return undefined;
  if (!found || ran.some((c) => !found.read.has(c))) return "given before it ran";
  const inside = ran.filter((c) => found.carried.has(c)).length;
  const what = ran.length === 1 ? "the transaction" : "the transactions";
  if (inside === 0) return `not in ${what} that ran`;
  return inside === ran.length
    ? `in ${what} that ran`
    : `in ${inside} of the ${ran.length} transactions that ran`;
}

/**
 * Build the view of a proposal. With the treasury's live state it also revalidates, and the
 * decode of each chunk uses the live rules, expiry time and spending headroom.
 */
export function inspectProposal(
  p: Proposal,
  state?: RevalidationState,
  units?: TokenUnits,
  carried?: CarriedApprovers,
): ProposalView {
  const done = p.chunks.every((c) => c.state === "executed");
  // Nothing is left to judge once every chunk has run: today's rules say nothing about then.
  const revalidation = state && !done ? revalidateProposal(p, state) : undefined;
  // Chunks run in order, so a chunk's governance change is read against the rules as the chunks
  // before it that have not run yet will leave them (lower a threshold, then remove the signer that
  // no longer fits): decoded alone against the live rules, the second would look like a lockout.
  let rulesAhead: readonly RuleView[] | undefined =
    state && isSmartState(state) ? state.rules : undefined;
  const chunksRead: ChunkView[] = p.chunks.map((c) => {
    const decode = (() => {
      const ran = c.state === "executed";
      if (isSmartChunk(c.signable)) {
        const ctx = !ran && state && isSmartState(state) ? state : undefined;
        const d = describeProposal(
          c.signable,
          units,
          ctx
            ? {
                ledger: ctx.ledger,
                ...(ctx.closeTime === undefined ? {} : { closeTime: ctx.closeTime }),
                rules: rulesAhead ?? ctx.rules,
                ...(ctx.headroom ? { headroom: ctx.headroom } : {}),
                ...(ctx.wasmHashes ? { wasmHashes: ctx.wasmHashes } : {}),
              }
            : {},
        );
        if (rulesAhead && !ran) rulesAhead = projectRules(rulesAhead, d.effects);
        // Only the ways of signing that a signer of the treasury has. Unread rules say nothing, so
        // then every way is shown.
        if (ctx) {
          const usable = walletsOf(ctx.rules);
          return { ...d, walletChecks: d.walletChecks.filter((w) => usable.has(w.wallet)) };
        }
        // "The live rules were not read" is about a change still to be made.
        return ran
          ? { ...d, warnings: d.warnings.filter((w) => w.code !== "governance-unchecked") }
          : d;
      }
      if (!isClassicChunk(c.signable)) throw new Error("Unknown chunk");
      const ctx = !ran && state && !isSmartState(state) ? (state as ClassicState) : undefined;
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
  // The chain does not enforce the order of chunks. A chunk that would leave the treasury somewhere
  // unplanned if it ran before the chunks that come first says so, on the decode every signer reads.
  const risks =
    state && isSmartState(state)
      ? outOfOrderRisks(
          chunksRead.flatMap((c) =>
            c.state !== "executed" && "effects" in c.decode
              ? [{ index: c.index, effects: c.decode.effects }]
              : [],
          ),
          state.rules,
          state.ledger,
          p.treasury,
        )
      : new Map<number, string>();
  const chunks: ChunkView[] = chunksRead.map((c) => {
    const why = risks.get(c.index);
    if (why === undefined || !("effects" in c.decode)) return c;
    return {
      ...c,
      decode: {
        ...c.decode,
        warnings: [
          ...c.decode.warnings,
          {
            severity: "critical" as const,
            code: "chunk-order",
            message: `The chain does not enforce the order of the chunks of a proposal, and this one is unsafe out of order: ${why}. This product runs the chunks in order and refuses to run this one earlier, but anyone who holds the approvals can send a chunk by other tools.`,
          },
        ],
      },
    };
  });
  const signers: SignerView[] = [...new Set(p.approvals.map((a) => a.signer))].map((signer) => {
    const mine = p.approvals.filter((a) => a.signer === signer);
    const standings = (revalidation?.chunks ?? [])
      .flatMap((c) => c.approvals)
      .filter((s) => s.signer === signer);
    const counting = standings.filter((s) => s.counts).length;
    const ran = ranText(p, mine, carried?.get(signer));
    return {
      signer,
      chunks: mine.length,
      ...(standings.length > 0
        ? {
            counts:
              counting === 0
                ? ("none" as const)
                : counting === standings.length
                  ? ("all" as const)
                  : ("some" as const),
          }
        : {}),
      ...(ran === undefined ? {} : { ran }),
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
