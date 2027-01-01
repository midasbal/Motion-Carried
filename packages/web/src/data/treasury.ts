import {
  assetTitle,
  bootstrapHeldOutside,
  buildAuditPack,
  buildAuthorityMap,
  bundlesOf,
  describeAuditPack,
  OPEN_STATUSES,
  POOL_OPENING_SAID,
  type PoolEvent,
  plain,
  poolKey,
  REPORT_PERIODS,
  type ReportPeriod,
  readAccountRules,
  readAttention,
  readOpenProposals,
  renderAttention,
  renderAuthorityMap,
  renderSpendingReport,
  renderStatement,
  renderTreasuryHealth,
  type Statement,
  signerLabel,
  spendingCsv,
  spendingReport,
  statusWords,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { loadBooks, openBooksEnv } from "@motion-carried/indexer";
import { type rpc, StrKey } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { sentenceOfProposal } from "./proposal.js";
import { CLASSIC_REFERENCE_PROPOSALS_LINE, CLASSIC_REFERENCE_TREASURY } from "./reference.js";
import { failureText, short, utcMinute } from "./text.js";
import type { TreasuryReads } from "./treasury-read.js";

/** A treasury address is a G account or a C contract; the page has already checked which. */
export const isClassic = (address: string): boolean => address.startsWith("G");

/**
 * The pool answers a treasury with private reads and no token exactly as a treasury it knows
 * nothing about, so an empty answer is shown with the pointer to the tokens page, unless this
 * browser holds a token for the treasury (then the answer is what it is).
 */
export function holdsTokenFor(app: AppEnv, treasury: string): boolean {
  if (app.poolUrl === undefined) return false;
  const scope = { pool: poolKey(app.poolUrl), network: app.network.name, treasury };
  return app.tokens.tokensFor(scope, app.now()).length > 0;
}

const PRIVATE_HINT =
  "If this treasury has private reads, the pool shows nothing without its read token: save the token on the Read tokens page.";

export interface OpenProposalRow {
  readonly id: string;
  readonly shortId: string;
  readonly status: string;
  readonly label?: string;
  readonly chunks: number;
  readonly createdAt: string;
}

export interface OpenProposalsSection {
  readonly rows: readonly OpenProposalRow[];
  /** More are open than were read. */
  readonly cut: boolean;
  /** Said when there are none. */
  readonly empty?: string;
}

export async function loadOpenProposals(
  app: AppEnv,
  treasury: string,
  control?: { readonly report: (text: string) => void },
): Promise<OpenProposalsSection> {
  if (treasury === CLASSIC_REFERENCE_TREASURY) {
    return { rows: [], cut: false, empty: CLASSIC_REFERENCE_PROPOSALS_LINE };
  }
  let read = 0;
  const { proposals, cut } = await readOpenProposals(app.client(), treasury, undefined, () => {
    read += 1;
    control?.report(`Read ${read} step${read === 1 ? "" : "s"} of the open proposals.`);
  });
  const rows = proposals.map(
    (p): OpenProposalRow => ({
      id: p.id,
      shortId: short(p.id),
      status: plain(statusWords(p)),
      ...(p.label === undefined ? {} : { label: plain(p.label) }),
      chunks: p.chunks.length,
      createdAt: utcMinute(p.createdAt),
    }),
  );
  return {
    rows,
    cut,
    ...(rows.length === 0
      ? { empty: `No open proposals.${holdsTokenFor(app, treasury) ? "" : ` ${PRIVATE_HINT}`}` }
      : {}),
  };
}

/** One line of the treasury's proposals: its number, what it does, where it stands and the page that holds the rest. */
export interface ProposalListRow {
  readonly id: string;
  readonly shortId: string;
  /** The pool's running number for the treasury (the pool's, not signed); absent when the pool gave none. */
  readonly number?: number;
  /** One plain sentence, the one the proposal page leads with. */
  readonly sentence: string;
  readonly status: string;
  readonly open: boolean;
}

export interface ProposalListSection {
  readonly rows: readonly ProposalListRow[];
  /** More proposals exist than were listed. */
  readonly cut: boolean;
  readonly empty?: string;
}

/** The statuses the pool calls open, which still take approvals or a send: listed before the others. */
const LISTED_OPEN = new Set<string>(OPEN_STATUSES);

/** How many proposals are read and decoded to a sentence; later ones are listed by number and status only. */
export const SENTENCES_READ = 20;

/**
 * Every proposal of a treasury the pool lists, one line each, open ones first and then the rest
 * newest first. The list is the pool's claim; each proposal that is described is fetched and
 * verified by the pool client, and its sentence is the proposal page's own (`sentenceOfProposal`).
 */
export async function loadProposalList(
  app: AppEnv,
  treasury: string,
  control?: { readonly report: (text: string) => void },
): Promise<ProposalListSection> {
  // The classic reference was never registered with the pool: there is nothing to ask it, and the
  // private-reads hint would be wrong for it.
  if (treasury === CLASSIC_REFERENCE_TREASURY) {
    return { rows: [], cut: false, empty: CLASSIC_REFERENCE_PROPOSALS_LINE };
  }
  const listed = await app.client().listAll(treasury);
  const ordered = [...listed.items].sort((a, b) => {
    const open = Number(LISTED_OPEN.has(b.status)) - Number(LISTED_OPEN.has(a.status));
    return open !== 0 ? open : (b.number ?? 0) - (a.number ?? 0) || b.createdAt - a.createdAt;
  });
  const rows: ProposalListRow[] = [];
  let read = 0;
  for (let i = 0; i < ordered.length; i += 4) {
    const batch = await Promise.all(
      ordered.slice(i, i + 4).map(async (item, j): Promise<ProposalListRow> => {
        const base = {
          id: item.id,
          shortId: short(item.id),
          ...(item.number === undefined ? {} : { number: item.number }),
          open: LISTED_OPEN.has(item.status),
        };
        if (i + j >= SENTENCES_READ) {
          return {
            ...base,
            sentence: "Open it to read what it does.",
            status: plain(item.status),
          };
        }
        try {
          const verified = await app.client().fetch(item.id);
          return {
            ...base,
            ...(base.number === undefined && verified.number !== undefined
              ? { number: verified.number }
              : {}),
            sentence: plain(await sentenceOfProposal(app, verified)),
            status: plain(statusWords(verified.proposal)),
          };
        } catch (e) {
          return {
            ...base,
            sentence: `Could not be read here: ${failureText(e)}`,
            status: plain(item.status),
          };
        }
      }),
    );
    rows.push(...batch);
    read += batch.length;
    control?.report(`Read ${read} of ${ordered.length} proposals.`);
  }
  return {
    rows,
    cut: listed.truncated,
    ...(rows.length === 0
      ? { empty: `No proposals.${holdsTokenFor(app, treasury) ? "" : ` ${PRIVATE_HINT}`}` }
      : {}),
  };
}

/** Why the faucet button is off while a key outside the team still holds the setup rule 0. */
export function bootstrapFundReason(holder: string): string {
  return `Off until setup rule 0 is removed: ${holder} still holds it, outside the rules of your team, and alone can authorize anything this treasury can do. Test lumens sent here would sit under that one key. Your governance signers remove rule 0 with a proposal (the Govern page, or the create page's "Propose removing rule 0"); then funding is on.`;
}

/** The one line beside the payout link while that rule 0 is in place. */
export function bootstrapPayoutWarning(holder: string): string {
  return `Warning: setup rule 0 is still in place, held by ${holder} outside your team's rules; do not fund this treasury or rely on a payout from it until it is removed.`;
}

/**
 * Who still holds the setup rule 0 outside the team's rules, in the words the authority map uses
 * for a signer, or undefined when nobody does or the rules could not be read (the attention
 * section says when they cannot).
 */
export async function loadBootstrapHolder(
  app: AppEnv,
  reads: TreasuryReads,
): Promise<string | undefined> {
  try {
    const held = bootstrapHeldOutside(await reads.rules());
    if (!held) return undefined;
    const names = app.signerNames();
    return held.holders.map((h) => signerLabel(h, names)).join(", ");
  } catch {
    return undefined;
  }
}

/** What needs a person's hand on one proposal, as the attention read found it. */
export interface WaitingOn {
  /** Approvals counted, and approvals the most demanding unmet rule needs, when the read said. */
  readonly have?: number;
  readonly need?: number;
  /** It has its approvals and waits for someone to carry it out. */
  readonly carry: boolean;
  /** The signer this browser holds a passkey for has not approved it yet. */
  readonly yours: boolean;
}

/** The attention read twice over: its text as the command line prints it, and what it says about each proposal. */
export interface AttentionView {
  readonly text: string;
  /** Items that wait now (not the single points of failure or what is coming). */
  readonly waitingNow: number;
  /** Every item of any urgency, and the checks that could not be made. */
  readonly items: number;
  readonly notChecked: number;
  /** By the full proposal id. */
  readonly byProposal: ReadonlyMap<string, WaitingOn>;
  /** Each item as a sentence, with how soon it matters. */
  readonly lines: readonly { readonly urgency: "now" | "soon" | "risk"; readonly text: string }[];
  /** Each check that could not be made, with why. */
  readonly notCheckedWhy: readonly string[];
}

/** The authority map in the words of `carried authority`. */
export async function loadAttention(
  app: AppEnv,
  treasury: string,
  reads: TreasuryReads,
): Promise<string> {
  return (await loadAttentionView(app, treasury, reads)).text;
}

export async function loadAttentionView(
  app: AppEnv,
  treasury: string,
  reads: TreasuryReads,
): Promise<AttentionView> {
  const read = await readAttention(app.readers, app.network, () => app.client(), treasury, {
    shared: { authority: reads.authority, health: reads.health },
  });
  const byProposal = new Map<string, WaitingOn>();
  for (const item of read.items) {
    if (item.proposalId === undefined) continue;
    if (item.kind === "approve") {
      const counts = /has (\d+) of (\d+) approvals/.exec(item.text);
      byProposal.set(item.proposalId, {
        ...(counts ? { have: Number(counts[1]), need: Number(counts[2]) } : {}),
        carry: false,
        yours: item.yours === true,
      });
    } else if (item.kind === "run") {
      byProposal.set(item.proposalId, { carry: true, yours: false });
    }
  }
  return {
    text: renderAttention(read),
    waitingNow: read.items.filter((i) => i.urgency === "now").length,
    items: read.items.length,
    notChecked: read.notChecked.length,
    byProposal,
    lines: read.items.map((i) => ({ urgency: i.urgency, text: i.text })),
    notCheckedWhy: read.notChecked,
  };
}

/** The authority map twice over: the screen's text as the command line prints it, and each rule said in a sentence. */
export interface AuthorityView {
  readonly text: string;
  /** One line per rule: its name, what it asks for, what it covers and whether it can work. */
  readonly rules: readonly { readonly title: string; readonly says: string }[];
  /** The signers by name, with what kind each is. */
  readonly signers: readonly string[];
}

export async function loadAuthorityView(app: AppEnv, reads: TreasuryReads): Promise<AuthorityView> {
  const input = await reads.authority();
  const names = app.signerNames();
  const map = buildAuthorityMap(
    input.kind === "classic" ? input : { ...input, label: (s) => signerLabel(s, names) },
  );
  return { text: renderAuthorityMap(map, app.network.name), ...authorityWords(map) };
}

/** Each rule of an authority map said in a sentence, and its signers by name. */
export function authorityWords(map: ReturnType<typeof buildAuthorityMap>): {
  readonly rules: AuthorityView["rules"];
  readonly signers: AuthorityView["signers"];
} {
  return {
    rules: map.routes.map((r) => ({
      title: plain(r.title),
      says: plain(
        [
          r.requirement,
          r.scope === undefined ? "" : `Covers: ${r.scope}.`,
          r.limit === undefined ? "" : `Limit: ${r.limit.display} each ${r.limit.period}.`,
          r.status === "usable"
            ? ""
            : `It cannot work as it stands${r.why === undefined ? "" : `: ${r.why}`}`,
        ]
          .filter((s) => s !== "")
          .join(" "),
      ),
    })),
    signers: map.signers.map((s) => plain(`${s.label}${s.canApprove ? "" : " (cannot approve)"}`)),
  };
}

export async function loadAuthority(app: AppEnv, reads: TreasuryReads): Promise<string> {
  return (await loadAuthorityView(app, reads)).text;
}

/** The rent screen twice over: its text as the command line prints it, and its verdict line, which says it in one sentence. */
export interface HealthView {
  readonly text: string;
  readonly verdict: string;
  /** Rent only exists for a contract: a classic account has a reserve instead. */
  readonly classic: boolean;
}

export async function loadHealthView(reads: TreasuryReads): Promise<HealthView> {
  const h = await reads.health();
  const text = renderTreasuryHealth(h, "web");
  return {
    text,
    verdict: plain(text.split("\n")[0] ?? ""),
    classic: h.kind === "classic",
  };
}

/** The rent screen in the words of `carried health`. */
export async function loadHealth(reads: TreasuryReads): Promise<string> {
  return (await loadHealthView(reads)).text;
}

/** How long the chain is read directly (mainnet, or a treasury the pool has not read) before the read stops and says how far it got. */
export const BOOKS_SECONDS = 60;

/** Raised into a read that the person stopped. */
export class ReadStopped extends Error {
  constructor() {
    super("The read was stopped. Nothing is shown.");
    this.name = "ReadStopped";
  }
}

export interface BooksSection {
  readonly proven: boolean;
  /** The first sentence: whether the books are proved against the chain. */
  readonly headline: string;
  /** The assets and what each proof says. */
  readonly proofs: readonly string[];
  /** What the treasury holds of each asset as the statement closes, as decimal text with its unit. */
  readonly balances: readonly { readonly unit: string; readonly value: string }[];
  /** The statement in the words of `carried books`. */
  readonly statement: string;
  readonly source: string;
  /** What was paid, by payee, for each way of cutting time: text to read and files to take away. */
  readonly spending: readonly SpendingFiles[];
  /** Builds the audit pack for these books: the statement, its proof, the proposals behind the payments and who approved. */
  readonly makeAuditPack: (alive?: () => void) => Promise<AuditPackFile>;
  /**
   * Look-alike sentences about dust senders and the payees this treasury has paid. They come after
   * the statement (the comparison reads the chain's older payments, which takes a while and which
   * the proof does not depend on), they are never an error, and a pack made from these books has them.
   */
  readonly lookAlikes: Promise<readonly string[]>;
}

/** An audit pack ready to take away. */
export interface AuditPackFile {
  /** The file's text, as `carried audit pack` writes it. */
  readonly file: string;
  readonly name: string;
  readonly digest: string;
  /** What it holds, in the words of the command line. */
  readonly summary: string;
}

export interface SpendingFiles {
  readonly by: ReportPeriod;
  readonly text: string;
  readonly csv: string;
  readonly json: string;
}

const spendingOf = (statement: Statement): SpendingFiles[] =>
  REPORT_PERIODS.map((by) => {
    const report = spendingReport(statement, { by });
    return {
      by,
      text: renderSpendingReport(report),
      csv: spendingCsv(report),
      json: `${JSON.stringify(report, null, 2)}\n`,
    };
  });

/** A whole number of an asset's smallest unit as decimal text, with the asset's own decimals and no trailing zeros. */
export function decimalText(base: string, decimals: number): string {
  const n = BigInt(base);
  const abs = n < 0n ? -n : n;
  const unit = 10n ** BigInt(decimals);
  const frac = (abs % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${n < 0n ? "-" : ""}${abs / unit}${frac === "" ? "" : `.${frac}`}`;
}

/** The first sentence of the books: whether they are proved, and what the proof could not check. */
export function booksHeadline(statement: Pick<Statement, "proven" | "opening">): string {
  if (statement.proven) {
    return statement.opening.kind === "creation" && statement.opening.fromPool
      ? `Proved against the chain, except one fact it can no longer check: ${POOL_OPENING_SAID}`
      : "Proved: every asset listed adds up to the balance the chain reports.";
  }
  return statement.opening.kind === "unknown"
    ? "The books cannot be proved because the history is incomplete: see what each asset says below."
    : "Not proved: see what each asset says below.";
}

export async function loadBooksSection(
  app: AppEnv,
  treasury: string,
  control: { readonly signal: AbortSignal; readonly report: (text: string) => void },
): Promise<BooksSection> {
  const env = await openBooksEnv(
    app.network,
    app.now,
    app.network.rpcUrl,
    app.secondRpcUrl ?? false,
  );
  const pool = app.poolUrl === undefined ? undefined : { client: app.client(), url: app.poolUrl };
  const loaded = await loadBooks(env, treasury, {
    readers: app.readers,
    ...(pool ? { pool } : {}),
    seconds: BOOKS_SECONDS,
    lookAlikes: "later",
    ...(StrKey.isValidContract(treasury) && app.readers.rpc
      ? {
          rules: () =>
            readAccountRules(
              app.readers.rpc as rpc.Server,
              app.network,
              TESTNET_POLICIES,
              treasury,
              TESTNET_READ_SOURCE,
            ),
        }
      : {}),
    stoppedAdvice: "Run carried books with a longer --timeout to read further.",
    progress: (through, chain) => {
      if (control.signal.aborted) throw new ReadStopped();
      control.report(`Read the chain through ledger ${through} of ${chain}.`);
    },
  });
  if (control.signal.aborted) throw new ReadStopped();
  const { statement } = loaded;
  return {
    proven: statement.proven,
    headline: booksHeadline(statement),
    proofs: statement.assets.map((a) => plain(`${assetTitle(a)}: ${a.proof.status}`)),
    balances: statement.assets.map((a) => ({
      unit: plain(a.meta.code),
      value: decimalText(a.closing, a.meta.decimals),
    })),
    statement: renderStatement(statement, 15),
    spending: spendingOf(statement),
    source: plain(loaded.source),
    lookAlikes: (loaded.lookAlikeNotes ?? Promise.resolve([])).then((n) => n.map((s) => plain(s))),
    makeAuditPack: (alive) => makePack(app, treasury, loaded, alive),
  };
}

/**
 * The audit pack of books already read: the proposals behind the payments are fetched from the pool,
 * and a pool that cannot give them means no pack, since a pack without them would claim less than it
 * should. The file, its digest and the sentence about it are the command line's.
 */
export async function makePack(
  app: AppEnv,
  treasury: string,
  loaded: Awaited<ReturnType<typeof loadBooks>>,
  alive?: () => void,
): Promise<AuditPackFile> {
  let proposals: Awaited<ReturnType<typeof bundlesOf>>;
  try {
    proposals = await bundlesOf(app.client(false), loaded.links, app.now(), alive);
  } catch (e) {
    throw new Error(
      `The proposals behind the payments could not be fetched from the pool (${failureText(e)}). A pack without them would claim less than it should, so none was made.`,
    );
  }
  // The sentences that arrived late belong to the statement a pack states, as they do on the command line.
  const late = await (loaded.lookAlikeNotes ?? Promise.resolve([]));
  const pack = buildAuditPack({
    statement:
      late.length === 0
        ? loaded.statement
        : { ...loaded.statement, notes: [...loaded.statement.notes, ...late] },
    provenance: loaded.provenance,
    proposals,
    createdAt: app.now(),
  });
  return {
    file: `${JSON.stringify(pack, null, 2)}\n`,
    name: `audit-${treasury.slice(0, 8)}.json`,
    digest: pack.digest,
    summary: describeAuditPack({
      assets: loaded.statement.assets.length,
      proposals: proposals.length,
      transactions: loaded.provenance.length,
      proven: loaded.statement.proven,
    }),
  };
}

export interface EventRow {
  readonly seq: number;
  readonly type: string;
  readonly text: string;
  readonly at: string;
}

/** One event in a short plain line: the pool's own words, filtered. */
function eventText(e: PoolEvent): string {
  const parts = [e.short ? `proposal ${e.short}` : "treasury"];
  if (e.approvals) parts.push(`approvals ${e.approvals.have} of ${e.approvals.need ?? "?"}`);
  if (e.chunks) parts.push(`chunks ${e.chunks.done} of ${e.chunks.total}`);
  if (e.reason) parts.push(`reason ${e.reason}`);
  if (e.tx) parts.push(`transaction ${e.tx}`);
  return plain(parts.join(", "));
}

export interface EventsSection {
  readonly rows: readonly EventRow[];
  readonly empty?: string;
}

export async function loadEvents(app: AppEnv, treasury: string): Promise<EventsSection> {
  const { items } = await app.client().events(treasury, { limit: 20 });
  const rows = items.map(
    (e): EventRow => ({
      seq: e.seq,
      type: plain(e.type),
      text: eventText(e),
      at: utcMinute(e.at),
    }),
  );
  return {
    rows,
    ...(rows.length === 0
      ? { empty: `No events.${holdsTokenFor(app, treasury) ? "" : ` ${PRIVATE_HINT}`}` }
      : {}),
  };
}
