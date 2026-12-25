import { jsonRpc, scanTreasuryEvents } from "../books/read.js";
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
): Promise<KnownPayeeRead> {
  const out: KnownPayee[] = [];
  const notes: string[] = [];
  const unavailable: string[] = [];
  let horizonMore = false;
  let horizonRead = 0;
  if (kind === "smart") {
    try {
      if (!network.rpcUrl) throw new Error("this network has no Soroban RPC address");
      const scan = await scanTreasuryEvents(
        jsonRpc(network.rpcUrl),
        treasury,
        network.passphrase,
        1,
        {
          maxPages: KNOWN_EVENT_PAGES,
          deadline: Date.now() + KNOWN_EVENT_SECONDS * 1000,
          outgoingOnly: true,
        },
      );
      out.push(
        ...knownFromPayments(
          scan.movements.flatMap((m) =>
            m.kind === "transfer" && m.delta < 0n && m.counterparty ? [{ to: m.counterparty }] : [],
          ),
          "chain",
        ),
      );
      const first = scan.gaps[0]?.to;
      if (scan.gaps.length > 0 || scan.throughLedger < scan.latestLedger) {
        notes.push(
          `Known payees are based on the transfers out of this treasury in the ledgers the node still holds (${scan.oldestLedger} to ${scan.throughLedger})${first === undefined ? "" : ", not on anything older"}${alsoRead ? `, and ${alsoRead}` : ""}. An address paid before that counts as a first payment.`,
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
