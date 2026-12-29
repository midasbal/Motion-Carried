import { jsonRpc, scanTreasuryEvents } from "../books/read.js";
import type { Movement } from "../books/types.js";
import type { NetworkConfig } from "../network.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { whyText } from "../text.js";
import { type KnownPayee, knownFromPayments } from "./book.js";

/** How many payments of Horizon, and how much of the node's event window, the known-payee check reads at most. */
const KNOWN_HORIZON_PAGE = 200;
const KNOWN_HORIZON_PAGES = 3;
const KNOWN_EVENT_PAGES = 25;
const KNOWN_EVENT_SECONDS = 12;

export interface KnownPayeeRead {
  readonly known: KnownPayee[];
  /** Plain sentences about how far back the list reaches, or which source could not be read. Show them. */
  readonly notes: string[];
  /** Sources that could not be read at all (each a plain reason): the check ran on less than it should. */
  readonly unavailable: string[];
}

/** The span of ledgers one request of the scan reads: about two days. */
const WINDOW_LEDGERS = 34_560;

/** How many windows of the scan are read at the same time. */
const WINDOWS_AT_ONCE = 4;

/** The answers of `read` for every item, in the order of the items, with at most `limit` reads going at once; the first failure is the failure of all. */
export async function readSideBySide<T, R>(
  items: readonly T[],
  limit: number,
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const at = next++;
      out[at] = await read(items[at] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * The transfers out of a treasury, newest first: the node's history is read in windows from the
 * latest ledger backwards, each window forwards (the node pages only that way), under one budget of
 * pages and seconds. A window the budget cuts short gives nothing it did not read, and `oldestCovered`
 * is the first ledger of the oldest window read completely, so the read always says how far back it
 * truly reaches.
 */
export async function scanNewestFirst(
  rpc: ReturnType<typeof jsonRpc>,
  treasury: string,
  passphrase: string,
): Promise<{
  movements: Movement[];
  oldestCovered: number;
  oldestHeld: number;
  latest: number;
}> {
  const health = await rpc.call<{ latestLedger: number; oldestLedger: number }>("getHealth");
  const deadline = Date.now() + KNOWN_EVENT_SECONDS * 1000;
  const movements: Movement[] = [];
  // The windows, newest first. Each is paged forwards one request after another (the node's cursor
  // only goes that way), but the windows do not depend on one another, so several are read side by
  // side: the same ledgers are read in a fraction of the time, and the budget of seconds reaches
  // further back than it did when they were read one after another.
  const windows: { from: number; to: number }[] = [];
  for (
    let high = health.latestLedger;
    high >= health.oldestLedger && windows.length < KNOWN_EVENT_PAGES;
  ) {
    const from = Math.max(health.oldestLedger, high - WINDOW_LEDGERS + 1);
    windows.push({ from, to: high });
    high = from - 1;
  }
  // A window is not started once the windows already read have used the budget of pages, so the
  // node is not asked for history the read will not count.
  let spent = 0;
  const scans = await readSideBySide(windows, WINDOWS_AT_ONCE, async (w) => {
    if (spent >= KNOWN_EVENT_PAGES || Date.now() > deadline) return undefined;
    const scan = await scanTreasuryEvents(rpc, treasury, passphrase, w.from, {
      to: w.to,
      maxPages: KNOWN_EVENT_PAGES,
      deadline,
      outgoingOnly: true,
    });
    spent += Math.max(1, scan.pagesRead ?? 1);
    return scan;
  });
  // They are taken in order, newest first, as they were: the read reaches back as far as the first
  // window that was not read completely, and says so.
  let pages = KNOWN_EVENT_PAGES;
  let oldestCovered = health.latestLedger + 1;
  for (const [i, w] of windows.entries()) {
    if (pages <= 0) break;
    const scan = scans[i];
    if (scan === undefined) break;
    movements.push(...scan.movements);
    pages -= Math.max(1, scan.pagesRead ?? 1);
    if (scan.throughLedger < w.to) break;
    oldestCovered = w.from;
  }
  return {
    movements,
    oldestCovered,
    oldestHeld: health.oldestLedger,
    latest: health.latestLedger,
  };
}

/** The same address listed twice is listed once; a named entry (the person's own book) is always kept. */
export function uniquePayees(list: readonly KnownPayee[]): KnownPayee[] {
  const seen = new Set<string>();
  return list.filter((k) => {
    const dup = seen.has(k.address) && !k.name;
    seen.add(k.address);
    return !dup;
  });
}

/**
 * Addresses this treasury has paid, read from the chain and nowhere else: its payments on Horizon
 * (a classic account) or the transfers out of it in the events the node still holds (a smart one),
 * with how far back they reach: an address paid earlier than that counts as new, which is the safe
 * way to be wrong. The pool is not a source: a pool that lied could make a stranger's address look
 * like an old payee and silence the first-payment guard. A source that cannot be read is named in
 * `unavailable` and the rest still counts.
 */
export async function readKnownPayees(
  readers: ChainReaders,
  network: NetworkConfig,
  treasury: string,
  kind: "classic" | "smart",
  /** Another source the caller adds to the list (the person's own book), named in the note about how far back the list reaches. */
  alsoRead?: string,
  /** The ledger the treasury was created at, when it is known from its creation transaction: a read that reaches it has read every payment. */
  createdAt?: number,
): Promise<KnownPayeeRead> {
  const out: KnownPayee[] = [];
  const notes: string[] = [];
  const unavailable: string[] = [];
  let horizonMore = false;
  let horizonRead = 0;
  if (kind === "smart") {
    try {
      if (!network.rpcUrl) throw new Error("this network has no Soroban RPC address");
      const scan = await scanNewestFirst(jsonRpc(network.rpcUrl), treasury, network.passphrase);
      out.push(
        ...knownFromPayments(
          scan.movements.flatMap((m) =>
            m.kind === "transfer" && m.delta < 0n && m.counterparty ? [{ to: m.counterparty }] : [],
          ),
          "chain",
        ),
      );
      // The newest ledgers are read first, so a read that runs out of budget loses the oldest end,
      // never the recent payments that an address-poisoning copy imitates.
      if (scan.oldestCovered > scan.latest) {
        notes.push(
          `Known payees could not be based on any of the node's ledgers: the read stopped at its time or page limit first${alsoRead ? `, and ${alsoRead}` : ""}. An address paid before counts as a first payment.`,
        );
      } else if (createdAt !== undefined && scan.oldestCovered <= createdAt) {
        // Nothing can have been paid before the treasury existed: the read is the whole history.
        notes.push(
          `Known payees: every payment out of this treasury since it was created (ledger ${createdAt}) was read, in ledgers ${scan.oldestCovered} to ${scan.latest}${alsoRead ? `, and ${alsoRead}` : ""}.`,
        );
      } else if (scan.oldestCovered > 1) {
        notes.push(
          `Known payees are based on the transfers out of this treasury in ledgers ${scan.oldestCovered} to ${scan.latest}${scan.oldestCovered > scan.oldestHeld ? `, not on the ledgers back to ${scan.oldestHeld} that the node still holds (the read stopped at its time or page limit)` : ", the ledgers the node still holds, and not on anything older"}${alsoRead ? `, and ${alsoRead}` : ""}. An address paid before that counts as a first payment.`,
        );
      }
    } catch (e) {
      unavailable.push(`the treasury's transfers on the network (${whyText(e)})`);
    }
  }
  if (kind === "classic") {
    try {
      if (!readers.horizon) throw new Error("no Horizon reader was given");
      let page = await readers.horizon
        .payments()
        .forAccount(treasury)
        .order("desc")
        .limit(KNOWN_HORIZON_PAGE)
        .call();
      for (let i = 0; i < KNOWN_HORIZON_PAGES; i++) {
        const sent = page.records.flatMap((r) => {
          const rec = r as unknown as {
            type: string;
            from?: string;
            to?: string;
            account?: string;
            funder?: string;
          };
          if (rec.type === "payment" && rec.from === treasury && rec.to) return [{ to: rec.to }];
          if (rec.type === "create_account" && rec.funder === treasury && rec.account)
            return [{ to: rec.account }];
          return [];
        });
        horizonRead += page.records.length;
        out.push(...knownFromPayments(sent, "chain"));
        if (page.records.length < KNOWN_HORIZON_PAGE) break;
        if (i === KNOWN_HORIZON_PAGES - 1) {
          horizonMore = true;
          break;
        }
        page = await page.next();
      }
    } catch (e) {
      unavailable.push(`the treasury's payments on Horizon (${whyText(e)})`);
    }
  }
  if (horizonMore) {
    notes.push(
      `Known payees are based on the last ${horizonRead} Horizon payments (there are more)${alsoRead ? `, and ${alsoRead}` : ""}. An address paid before that counts as a first payment.`,
    );
  }
  return { known: uniquePayees(out), notes, unavailable };
}
