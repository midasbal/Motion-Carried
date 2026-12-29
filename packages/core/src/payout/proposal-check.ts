import { ordersAddedBy } from "../accounts/decode-governance.js";
import { type SmartProposal, verifySmartProposal } from "../accounts/proposal.js";
import { type DustSuspect, dustSendersOfMovements } from "../books/dust.js";
import { movementFromJson } from "../books/types.js";
import { type NetworkConfig, networkByName } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import type { ChainReaders } from "../proposals/inflight.js";
import type { Proposal } from "../proposals/model.js";
import { ReadRefused } from "../refused.js";
import { whyText } from "../text.js";
import { checkPayees, type KnownPayee, type LookalikeWindow, type PayeeFinding } from "./book.js";
import { type KnownPayeeRead, readKnownPayees, uniquePayees } from "./known.js";
import { formatAmount, type PayeeLine } from "./list.js";
import { proposalPayments } from "./payments.js";

/** "HEAD,TAIL" as numbers, or undefined for the default window. */
export function parseLookalikeWindow(text: string | undefined): LookalikeWindow | undefined {
  if (text === undefined) return undefined;
  const m = /^(\d+),(\d+)$/.exec(text);
  const head = Number(m?.[1]);
  const tail = Number(m?.[2]);
  if (!m || head < 1 || tail < 1 || head + tail > 40)
    throw new ReadRefused(`"${text}" is not HEAD,TAIL: two whole numbers such as 5,4.`);
  return { head, tail };
}

/** What the pool says about a treasury's books. */
export type BookStatusAnswer = Awaited<ReturnType<PoolClient["bookStatus"]>>;

/** The pool's question about a treasury's books, asked now and held for the one check that needs it twice. A failure is held as a rejection that every user of it handles as it handled its own. */
export function askBookStatus(
  client: () => PoolClient,
  treasury: string,
): Promise<BookStatusAnswer> {
  const asked = (async () => client().bookStatus(treasury))();
  asked.catch(() => undefined);
  return asked;
}

export interface DustCheck {
  readonly suspects: readonly DustSuspect[];
  /** Why the guard could not run (no books at the pool, or the read failed); undefined when it ran. */
  readonly unavailable?: string;
}

/**
 * Addresses that look like address poisoning in this treasury's books at the pool: they sent dust
 * and little else and were never paid (see DUST_SENDER_ALLOWANCE). When the pool has no books for
 * the treasury, or the read fails, the guard did not run and the answer says why: a missing guard is
 * not a clean result.
 */
export async function dustCheck(
  client: () => PoolClient,
  treasury: string,
  /** The pool's answer about this treasury's books when the caller asked it already for the same check: used, not asked again. */
  status?: Promise<BookStatusAnswer>,
): Promise<DustCheck> {
  try {
    const pool = client();
    await (status ?? pool.bookStatus(treasury));
    const moves = (await pool.movements(treasury)).map(movementFromJson);
    return { suspects: dustSendersOfMovements(moves) };
  } catch (e) {
    return { suspects: [], unavailable: whyText(e) };
  }
}

/**
 * The ledger a treasury was created at, when the pool read its creation transaction and it checked
 * out (the books begin there). Undefined when the pool does not know it, or cannot be asked.
 */
export async function createdLedgerOf(
  client: () => PoolClient,
  treasury: string,
  /** The pool's answer about this treasury's books when the caller asked it already: used, not asked again. */
  asked?: Promise<BookStatusAnswer>,
): Promise<number | undefined> {
  try {
    const status = await (asked ?? client().bookStatus(treasury));
    return status.atCreation ? status.fromLedger : undefined;
  } catch {
    return undefined;
  }
}

/** Addresses a person keeps themselves (the CLI's payee book on disk, a browser's own list), added to what the pool and the chain show. */
export interface PayeeBook {
  /** How the person calls it in the note about how far back the known payees reach. */
  readonly label: string;
  readonly known: readonly KnownPayee[];
  /** Plain reasons the book could not be read; the check ran on less. */
  readonly unavailable?: readonly string[];
}

/**
 * Addresses this treasury has paid, from the chain (Horizon for a classic account, the node's
 * events for a smart one) and the person's own book, with how far back the chain reaches: an
 * address paid earlier than that counts as new. The pool is not a source.
 */
export async function knownPayeesRead(
  readers: ChainReaders,
  network: NetworkConfig,
  treasury: string,
  kind: "classic" | "smart",
  book?: PayeeBook,
  createdAt?: number,
): Promise<KnownPayeeRead> {
  const read = await readKnownPayees(readers, network, treasury, kind, book?.label, createdAt);
  if (!book) return read;
  return {
    known: uniquePayees([...read.known, ...book.known]),
    notes: read.notes,
    unavailable: [...read.unavailable, ...(book.unavailable ?? [])],
  };
}

export interface ProposalPayeeFinding extends PayeeFinding {
  /** True for a look-alike of a known payee and for an address that only ever sent dust: the signer must confirm it. */
  readonly critical: boolean;
}

export interface ProposalPayeeCheck {
  /** Every finding, critical ones included, with the full address and the line (the payment's position among the unexecuted payments). */
  readonly findings: readonly ProposalPayeeFinding[];
  /** Full addresses this treasury has never paid: the signer types their last characters. */
  readonly firstPayees: readonly string[];
  readonly critical: readonly ProposalPayeeFinding[];
  /** Plain reasons a source could not be read; the check ran on less, and the screen must say so. */
  readonly unavailable: readonly string[];
  /** How far back the known-payee list reaches, when it does not reach the beginning. */
  readonly notes: readonly string[];
}

/**
 * The payments of a proposal that have not run yet, as payee lines, with the destinations its
 * transactions create. Each line carries the exact base units the transactions move (`units`) and
 * whether its operation creates the account (`creates`); `amount` is only a rendering with seven
 * places, so a token with another scale is judged by what it will really move.
 */
export function openPayments(p: Proposal): { lines: PayeeLine[]; creates: Set<string> } {
  const lines: PayeeLine[] = [];
  const creates = new Set<string>();
  for (const x of proposalPayments(p)) {
    if (p.chunks[x.chunk]?.state === "executed") continue;
    if (x.createsAccount) creates.add(x.to);
    lines.push({
      line: lines.length + 1,
      to: x.to,
      amount: formatAmount(x.units),
      units: x.units,
      creates: x.createsAccount,
      asset: x.asset,
      ...(x.memo ? { memo: x.memo } : {}),
    });
  }
  return { lines, creates };
}

/** The payees of the standing orders a proposal creates and has not yet created, as payee lines. */
export function openOrderPayees(p: Proposal): PayeeLine[] {
  if (p.kind !== "smart") return [];
  const out: PayeeLine[] = [];
  p.chunks.forEach((chunk) => {
    if (chunk.state === "executed") return;
    const s = chunk.signable as SmartProposal;
    for (const c of verifySmartProposal(s).contexts) {
      for (const o of ordersAddedBy(c, s.account)) {
        out.push({
          line: out.length + 1,
          to: o.terms.payee,
          amount: formatAmount(o.terms.amount),
          units: o.terms.amount,
          creates: false,
          asset: { kind: "contract", contract: o.token },
        });
      }
    }
  });
  return out;
}

/**
 * The payee guard for an existing proposal, as the signer who approves it needs it: the same
 * checks the creator saw (look-alike of a known payee, first payment, address that only sent dust,
 * the person's payee book), run on the payments the proposal's signed material makes and have not
 * run yet. Nothing is refused here; the caller requires the typed confirmation.
 */
export async function checkProposalPayees(
  client: () => PoolClient,
  readers: ChainReaders,
  p: Proposal,
  opts: { readonly book?: PayeeBook; readonly lookalike?: LookalikeWindow } = {},
): Promise<ProposalPayeeCheck> {
  const paid = openPayments(p).lines;
  // A standing order's payee is paid later without anyone signing for each payment, so it is the
  // one place a wrong address is checked: it is read from the proposal and judged like a payout's.
  const lines = [
    ...paid,
    ...openOrderPayees(p).map((o, i) => ({ ...o, line: paid.length + i + 1 })),
  ];
  if (lines.length === 0) {
    return { findings: [], firstPayees: [], critical: [], unavailable: [], notes: [] };
  }
  // The pool is asked once about the books; the node's events (the slow read) and the pool's
  // movements for the dust guard go at the same time.
  const status = askBookStatus(client, p.treasury);
  const [known, dust] = await Promise.all([
    createdLedgerOf(client, p.treasury, status).then((created) =>
      knownPayeesRead(readers, networkByName(p.network), p.treasury, p.kind, opts.book, created),
    ),
    dustCheck(client, p.treasury, status),
  ]);
  const dustMap = new Map(dust.suspects.map((d) => [d.address, d.reason] as const));
  const findings = checkPayees(lines, known.known, opts.lookalike, dustMap).map((f) => ({
    ...f,
    critical: f.severity === "critical",
  }));
  const unavailable = [
    ...known.unavailable.map((u) => `known payees: ${u}`),
    ...(dust.unavailable ? [`dust guard unavailable: ${dust.unavailable}`] : []),
  ];
  return {
    findings,
    firstPayees: [
      ...new Set(findings.filter((f) => f.code === "first-payment").map((f) => f.address)),
    ],
    critical: findings.filter((f) => f.critical),
    unavailable,
    notes: known.notes,
  };
}
