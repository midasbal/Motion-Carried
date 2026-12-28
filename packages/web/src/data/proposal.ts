import {
  type Decoded,
  decodesOf,
  heldReasons,
  PoolError,
  type PoolProposal,
  plain,
  poolKey,
  recomputedSummary,
  renderView,
  screenOfProposal,
  statusWords,
  storedSignerLabel,
  withStoredCheck,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import { withCoverage } from "./independent.js";
import { explorerTx } from "./links.js";
import { plainBlock } from "./text.js";

export interface ChunkRow {
  readonly number: number;
  /** "landed", "failed (reason)", "sent, outcome not known" or what else the chunk's state says. */
  readonly state: string;
  readonly txHash?: string;
  readonly explorer?: string;
}

export interface ApprovalRow {
  /** The stored identity, one per row. */
  readonly id: string;
  /** The approver as a person reads it. */
  readonly signer: string;
  readonly chunks: number;
  /** Whether the approval counts against the treasury's rules now; absent without live state. */
  readonly counts?: string;
  /** What happened to their approvals of the chunks that have run. */
  readonly ran?: string;
  readonly revived: boolean;
}

/** One proposal, verified and ready to show. Every string is already plain. */
export interface ProposalPage {
  readonly id: string;
  readonly shortId: string;
  readonly treasury: string;
  /** Where it came from, in words. */
  readonly source: string;
  /** Exactly the block `carried verify ID --full` prints for the proposal. */
  readonly decode: string;
  readonly status: string;
  /** Every chunk has landed: what a page said earlier about the next chunk running is no longer true. */
  readonly everyChunkRun: boolean;
  readonly chunks: readonly ChunkRow[];
  readonly approvals: readonly ApprovalRow[];
  /** What could not be read or checked. */
  readonly notes: readonly string[];
  /** Why the proposal is held, when it is, in the words `carried execute` uses; empty otherwise. */
  readonly held: readonly string[];
  /** What the independent check run in this browser found, in the command line's words. */
  readonly independent: string;
  /** One line for each chunk: what the second implementation recomputed and compared, and what it did not read. */
  readonly independentCoverage: readonly string[];
  /** What that check guards against and what it does not. */
  readonly independentScope: string;
  readonly recomputed: string;
  /** What the proposal does, one plain sentence for each payment or change (at most three), as the decode words it. */
  readonly sentences: readonly string[];
  /** How many more payments or changes the proposal holds than the sentences show. */
  readonly moreSentences: number;
  /** The verified answer this page was made from: what "Watch this device refuse a lying pool" makes its altered copies of. Never sent anywhere. */
  readonly verified?: PoolProposal;
}

export const STATE_TEXT = {
  pending: "not sent",
  submitted: "sent, outcome not known",
  executed: "landed",
  failed: "failed",
  consumed: "authorization used on the chain, no transaction shown for it",
} as const;

/** The screen of a proposal as this app reads it: against its own chain, or with a note when the proposal is of another network. */
function screenFor(app: AppEnv, p: PoolProposal["proposal"]) {
  const sameNetwork = p.network === app.network.name;
  return screenOfProposal(
    sameNetwork ? app.readers : undefined,
    app.network,
    p,
    sameNetwork
      ? {}
      : {
          notRead: `this app is built for the ${app.network.name} and the proposal is for the ${p.network}`,
        },
  );
}

/**
 * What a proposal does in one line, as the top of its own page says it (the same screen and the
 * same `sentencesOf`): the first sentence, and how many more there are.
 */
export async function sentenceOfProposal(app: AppEnv, verified: PoolProposal): Promise<string> {
  const screen = await screenFor(app, verified.proposal);
  const { sentences, moreSentences } = sentencesOf(decodesOf(screen.view));
  const first = sentences[0] ?? "This proposal states nothing to read.";
  return moreSentences > 0 || sentences.length > 1
    ? `${first} (and ${sentences.length - 1 + moreSentences} more in it)`
    : first;
}

/**
 * Show a proposal that was verified (by the pool client or by `parseBundle`) the way the command
 * line's verify does: the same screen text, the same notes. A proposal of another network than the
 * app's is not read against this network's chain: that would show one chain's state under another's name.
 */
export async function pageOfProposal(
  app: AppEnv,
  verified: PoolProposal,
  source: string,
): Promise<ProposalPage> {
  const p = verified.proposal;
  const screen = await screenFor(app, p);
  const independent = withCoverage(await app.independent(p), p);
  const number =
    verified.number === undefined
      ? ""
      : `, #${verified.number} for this treasury in this pool (numbered by the pool, not signed, different in another pool)`;
  return {
    id: p.id,
    shortId: screen.view.shortId,
    treasury: plain(p.treasury),
    source: plain(`${source}${number}`),
    decode: renderView(screen.view, { full: true, signerNames: app.signerNames() }),
    status: plain(statusWords(p)),
    everyChunkRun: p.chunks.length > 0 && p.chunks.every((c) => c.state === "executed"),
    chunks: screen.view.chunks.map((c): ChunkRow => {
      const base = STATE_TEXT[c.state];
      const state = plain(c.state === "failed" && c.failure ? `${base} (${c.failure})` : base);
      return {
        number: c.index + 1,
        state,
        ...(c.txHash
          ? { txHash: plain(c.txHash), explorer: explorerTx(app.network.name, c.txHash) }
          : {}),
      };
    }),
    approvals: screen.view.signers.map((s) => ({
      id: plain(s.signer),
      signer: plain(withStoredCheck(s.signer, storedSignerLabel(s.signer, app.signerNames()))),
      chunks: s.chunks,
      ...(s.counts ? { counts: plain(s.counts) } : {}),
      ...(s.ran ? { ran: plain(s.ran) } : {}),
      revived: s.revived,
    })),
    held: heldReasons(screen.view),
    notes: [
      ...screen.notes.map((n) => plainBlock(n)),
      ...(verified.unverified ?? []).map((u) => plain(`Chunk ${u.chunk + 1}: ${u.reason}`)),
    ],
    independent: independent.text,
    independentCoverage: independent.coverage,
    independentScope: independent.scope,
    recomputed: `Recomputed here from the raw data: ${recomputedSummary(p)}. All equal what the proposal states.`,
    ...sentencesOf(decodesOf(screen.view)),
    verified,
  };
}

/** The most sentences the top of a proposal page states; the rest are counted and are in the details. */
const SENTENCES_SHOWN = 3;

/**
 * What the proposal does in the decode's own words: each payment's line ("Send 1.2345678 XLM to
 * ...") and each change's first line, or a chunk's first line when it has neither.
 */
export function sentencesOf(decodes: readonly Decoded[]): {
  sentences: readonly string[];
  moreSentences: number;
} {
  const all = decodes.flatMap((d) => {
    const named = d.lines.filter((l) => l.pays !== undefined || l.change !== undefined);
    return (named.length > 0 ? named : d.lines.slice(0, 1)).map((l) => plain(l.text));
  });
  return {
    sentences: all.slice(0, SENTENCES_SHOWN),
    moreSentences: Math.max(0, all.length - SENTENCES_SHOWN),
  };
}

/** What a read by proposal id found. */
export type ProposalRead =
  | { readonly found: true; readonly page: ProposalPage }
  | { readonly found: false; readonly message: string };

/**
 * The pool's own answer for "no such proposal" is also its answer for a treasury with private
 * reads and no token, so the sentence names both; the pointer to the tokens page is for a browser
 * that holds none.
 */
export function missingProposalText(app: AppEnv): string {
  const scope = { pool: poolKey(app.poolUrl ?? ""), network: app.network.name };
  const holds = app.tokens.tokensFor(scope, app.now()).length > 0;
  return holds
    ? "No proposal has this id, or the read tokens saved in this browser do not open it."
    : "No proposal has this id; if the treasury has private reads, save its read token on the Read tokens page.";
}

/** A proposal by id from the pool, verified here; `found: false` when the pool has none (or will not show it). */
export async function loadProposal(app: AppEnv, id: string): Promise<ProposalRead> {
  let verified: PoolProposal;
  try {
    verified = await app.client().fetch(id);
  } catch (e) {
    if (e instanceof PoolError && e.code === "not_found") {
      return { found: false, message: missingProposalText(app) };
    }
    throw e;
  }
  return { found: true, page: await pageOfProposal(app, verified, `pool ${app.poolUrl}`) };
}
