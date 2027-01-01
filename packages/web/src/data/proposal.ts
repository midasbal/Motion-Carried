import {
  checkProposalPayees,
  type Decoded,
  type DecodedChange,
  decodesOf,
  formatUnits,
  heldReasons,
  KNOWN_TOKEN_UNITS,
  PoolError,
  type PoolProposal,
  type Proposal,
  type ProposalPayeeCheck,
  type ProposalScreen,
  plain,
  poolKey,
  purposeOf,
  readTokenUnits,
  recomputedSummary,
  renderView,
  screenOfProposal,
  statusWords,
  storedSignerLabel,
  TESTNET_READ_SOURCE,
  type TokenUnits,
  withStoredCheck,
} from "@motion-carried/core";
import { type Stage, stageOf } from "../design/kit/values.js";
import type { AppEnv } from "./env.js";
import { type IndependentResult, withCoverage } from "./independent.js";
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

/**
 * What one read of a proposal gave, handed to the signing sections of the same page so that none of
 * them reads the proposal, the treasury's state or the independent check again: the proposal as the
 * pool verified it, the screen made from the chain's state, the browser's independent check, and
 * the payee guard's answer, which is read at most once and only when a section asks. A new read of
 * the page (after an approval, a send, a cancel) makes a new one; nothing here is kept across pages.
 */
export interface SharedRead {
  readonly proposal: Proposal;
  readonly screen: ProposalScreen;
  readonly independent: IndependentResult;
  /** The payee guard's answer for this proposal; the same answer for every caller of this read, asked again only after a failure. */
  readonly payees: () => Promise<ProposalPayeeCheck>;
}

/** A call made once: later callers get the same answer, except after a failure, which is forgotten so the next call asks again. */
export function once<T>(make: () => Promise<T>): () => Promise<T> {
  let held: Promise<T> | undefined;
  return () => {
    held ??= make().catch((e: unknown) => {
      held = undefined;
      throw e;
    });
    return held;
  };
}

/**
 * The reads a proposal's page and its signing sections share. `early` starts the payee guard at
 * once, beside the screen and the independent check, for the page that will need it.
 */
export async function sharedOf(app: AppEnv, p: Proposal, early = false): Promise<SharedRead> {
  const payees = once(() => checkProposalPayees(() => app.client(false), app.readers, p, {}));
  if (early) payees().catch(() => undefined);
  const [screen, independent] = await Promise.all([
    screenFor(app, p),
    app.independent(p).then((found) => withCoverage(found, p)),
  ]);
  return { proposal: p, screen, independent, payees };
}

/**
 * A status learned after the page was read: the pool's own answer to an approval or a send, which
 * is newer than the page it was made on. `on` is the page that read was made against.
 */
export interface LaterStatus {
  readonly status: string;
  readonly on: ProposalPage;
}

/**
 * The status the page shows: the latest read wins. An answer made against this very page is newer
 * than the page, so it is shown (the result line and the status line then say the same thing without
 * a reload); once the page has been read again it is a different page and its own status stands.
 */
export function statusShown(page: ProposalPage, later: LaterStatus | undefined): string {
  return later !== undefined && later.on === page ? later.status : page.status;
}

/** One proposal, verified and ready to show. Every string is already plain. */
export interface ProposalPage {
  /** What the signing sections of this page work from, so they read nothing the page has read. */
  readonly shared: SharedRead;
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
  /** The drafter's name for it ("Q4 contractor payout"), when there is one. */
  readonly label?: string;
  /** What it is for: a payout, a change of the treasury's rules, or something else a classic treasury does. */
  readonly purpose: "payout" | "governance" | "maintenance";
  /** Unix seconds. */
  readonly createdAt: number;
  /** The G address that drafted it: a claim, not an authenticated fact. */
  readonly creator: string;
  readonly expiry: { readonly unit: "ledger" | "time"; readonly value: number };
  /** What happened to it, in order, each line plain. */
  readonly history: readonly HistoryRow[];
  /** How many approvals it needs, when the treasury's rules could be read; else unknown. */
  readonly needed?: number;
  /** The code of its last step ("cancelled" tells a cancelled proposal from a refused one). */
  readonly lastCode?: string;
  /** Its history went through "ready": it had every approval before it stopped. */
  readonly wasApproved: boolean;
}

export interface HistoryRow {
  readonly at: number;
  readonly event: string;
  readonly to: string;
  readonly note: string;
}

/** The stage a proposal is at, for the lifecycle band; `status` is the newest status read. */
export function stageOfPage(page: ProposalPage, status: string): Stage {
  return stageOf(status, page.lastCode);
}

/** The most approvals any chunk still to run needs, from the rules the screen read; undefined when they were not read. */
function approvalsNeeded(screen: ProposalScreen): number | undefined {
  const rules = screen.view.chunks
    .filter((c) => c.state !== "executed")
    .flatMap((c) => c.standing?.rules ?? []);
  const required = rules.map((r) => r.required).filter((n): n is number => n !== null);
  return required.length === 0 ? undefined : Math.max(...required);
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
 * The decimals of the tokens whose spending limit the proposal changes: the network's own asset is
 * known, any other token is asked of the chain. A token that cannot be read is left out, and its
 * limit stays in base units in the decode's own words.
 */
async function limitUnits(
  app: AppEnv,
  p: PoolProposal["proposal"],
  decodes: readonly Decoded[],
): Promise<TokenUnits> {
  const others = limitTokensOf(decodes).filter((t) => KNOWN_TOKEN_UNITS[t] === undefined);
  const rpc = app.readers.rpc;
  if (others.length === 0 || !rpc || p.network !== app.network.name || p.network !== "testnet") {
    return KNOWN_TOKEN_UNITS;
  }
  try {
    const got = await readTokenUnits(rpc, app.network, TESTNET_READ_SOURCE, others);
    return { ...KNOWN_TOKEN_UNITS, ...got.units };
  } catch {
    return KNOWN_TOKEN_UNITS;
  }
}

/**
 * What a proposal does in one line, as the top of its own page says it (the same screen and the
 * same `sentencesOf`): the first sentence, and how many more there are.
 */
export async function sentenceOfProposal(app: AppEnv, verified: PoolProposal): Promise<string> {
  const screen = await screenFor(app, verified.proposal);
  const decodes = decodesOf(screen.view);
  const { sentences, moreSentences } = sentencesOf(
    decodes,
    await limitUnits(app, verified.proposal, decodes),
  );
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
  /** The page will have signing sections: the payee guard is started beside the other reads. */
  signing = false,
): Promise<ProposalPage> {
  const p = verified.proposal;
  const shared = await sharedOf(app, p, signing);
  const { screen, independent } = shared;
  const number =
    verified.number === undefined
      ? ""
      : `, #${verified.number} for this treasury in this pool (numbered by the pool, not signed, different in another pool)`;
  return {
    shared,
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
    ...sentencesOf(decodesOf(screen.view), await limitUnits(app, p, decodesOf(screen.view))),
    verified,
    ...(p.label === undefined ? {} : { label: plain(p.label) }),
    purpose: purposeOf(p),
    createdAt: p.createdAt,
    creator: plain(p.creator),
    expiry: p.expiry,
    history: p.history.map((h) => ({
      at: h.at,
      event: plain(h.event),
      to: h.to,
      note: plain(h.note),
    })),
    ...(approvalsNeeded(screen) === undefined ? {} : { needed: approvalsNeeded(screen) }),
    ...(p.history.at(-1)?.code === undefined ? {} : { lastCode: p.history.at(-1)?.code }),
    wasApproved: p.history.some((h) => h.to === "ready"),
  };
}

const ADDS_RULE = /^Add a new rule named /;
const ORDER_POLICY_LINE = /^Policy: standing order \([^)]*\): (pays exactly .*)$/s;

/**
 * A rule that creates a standing order, said as one: its name and the decode's own sentence of the
 * terms (token, payee, amount, period, number of payments, first due). The decode's lines are not
 * changed; the page's lead sentence is made from two of them.
 */
export function orderSentence(lines: readonly { readonly text: string }[]): string | undefined {
  const terms = lines.map((l) => ORDER_POLICY_LINE.exec(l.text)?.[1]).find((t) => t !== undefined);
  if (terms === undefined) return undefined;
  const name = /^Add a new rule named ("[^"]*")/.exec(lines[0]?.text ?? "")?.[1];
  return `Add a standing order${name ? ` ${name}` : ""}: ${terms}`;
}

const LIMIT_LINE = /^Change the spending limit of /;

/** The rule's name as the call spells it: the bytes of the name, read as text when they are plain text. */
function ruleNameOf(nameHex: string): string | undefined {
  if (!/^(?:[0-9a-f]{2})+$/i.test(nameHex)) return undefined;
  try {
    const bytes = Uint8Array.from(nameHex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return /^[\x20-\x7e]{1,64}$/.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The tokens whose spending limit a proposal changes, from the decode's own data on its lines. */
export function limitTokensOf(decodes: readonly Decoded[]): string[] {
  const tokens = new Set<string>();
  for (const d of decodes) {
    for (const l of d.lines) {
      const c = l.change;
      if (c?.kind === "set-limit" && c.rule.scope.kind === "call") {
        tokens.add(c.rule.scope.contract);
      }
    }
  }
  return [...tokens];
}

/**
 * A change of a spending limit, said in the token's own units: the rule's number and name from the
 * call, and the limit in the token's decimals ("Change the spending limit of rule 2 "payout XLM"
 * to 300 XLM per period."). It is made from the decode's data on the line, not from its text, so it
 * reads the same whether or not the treasury's own rules were read when the decode was made; the
 * aside about that stays in the details. When the token's decimals are not known the decode's own
 * line stands, in base units, because a guessed unit would be wrong by a power of ten.
 */
export function limitSentence(
  line: { readonly text: string; readonly change?: DecodedChange },
  units: TokenUnits,
): string | undefined {
  const c = line.change;
  if (c?.kind !== "set-limit" || !LIMIT_LINE.test(line.text)) return undefined;
  if (c.rule.scope.kind !== "call") return undefined;
  const unit = units[c.rule.scope.contract];
  if (unit?.decimals === undefined) return undefined;
  const name = ruleNameOf(c.rule.nameHex);
  return `Change the spending limit of rule ${c.rule.id}${name ? ` "${name}"` : ""} to ${formatUnits(c.limit, unit)} per period.`;
}

/** The most sentences the top of a proposal page states; the rest are counted and are in the details. */
const SENTENCES_SHOWN = 3;

/**
 * What the proposal does in the decode's own words: each payment's line ("Send 1.2345678 XLM to
 * ...") and each change's first line, or a chunk's first line when it has neither. A new standing
 * order and a change of a spending limit are said in the page's own sentence (made from the same
 * data); `units` are the decimals of the tokens a limit change names.
 */
export function sentencesOf(
  decodes: readonly Decoded[],
  units: TokenUnits = KNOWN_TOKEN_UNITS,
): {
  sentences: readonly string[];
  moreSentences: number;
} {
  const all = decodes.flatMap((d) => {
    const named = d.lines.filter((l) => l.pays !== undefined || l.change !== undefined);
    const order = orderSentence(d.lines);
    return (named.length > 0 ? named : d.lines.slice(0, 1)).map((l) =>
      plain(
        order !== undefined && ADDS_RULE.test(l.text) ? order : (limitSentence(l, units) ?? l.text),
      ),
    );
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
    : "No proposal has this id; if the treasury has private reads, save its read token on the Private treasuries page.";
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
  return {
    found: true,
    page: await pageOfProposal(app, verified, `pool ${app.poolUrl}`, true),
  };
}
