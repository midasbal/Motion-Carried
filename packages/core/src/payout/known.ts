import type { PoolClient } from "../pool/client.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { whyText } from "../text.js";
import { type KnownPayee, knownFromPayments } from "./book.js";
import { proposalPayments } from "./payments.js";

/** How many executed proposals of the pool, and how many payments of Horizon, the known-payee check reads at most. */
const KNOWN_POOL_PROPOSALS = 20;
const KNOWN_HORIZON_PAGE = 200;
const KNOWN_HORIZON_PAGES = 3;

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
 * Addresses this treasury has paid, from the pool's executed proposals and (for a classic account)
 * its payments on Horizon, with how far back they reach: an address paid earlier than that counts
 * as new. A source that cannot be read is named in `unavailable` and the rest still counts.
 */
export async function readKnownPayees(
  /** Made when the pool is asked, so a pool that cannot even be addressed (none is configured) is a source that is unavailable, not a failure. */
  client: () => PoolClient,
  readers: ChainReaders,
  treasury: string,
  kind: "classic" | "smart",
  /** Another source the caller adds to the list (the person's own book), named in the note about how far back the list reaches. */
  alsoRead?: string,
): Promise<KnownPayeeRead> {
  const out: KnownPayee[] = [];
  const notes: string[] = [];
  const unavailable: string[] = [];
  let poolMore = false;
  let poolRead = 0;
  try {
    const pool = client();
    const list = await pool.list(treasury, { status: ["executed"], limit: KNOWN_POOL_PROPOSALS });
    poolMore = list.next !== undefined;
    for (const item of list.items) {
      try {
        const view = await pool.get(item.id);
        if (!view.unchanged)
          out.push(...knownFromPayments(proposalPayments(view.view.proposal), "pool"));
        poolRead++;
      } catch {
        // One proposal that cannot be read does not stop the others.
      }
    }
    if (poolRead < list.items.length) {
      notes.push(
        `${list.items.length - poolRead} executed proposals could not be read from the pool.`,
      );
    }
  } catch (e) {
    unavailable.push(`the pool's executed proposals (${whyText(e)})`);
  }
  let horizonMore = false;
  let horizonRead = 0;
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
  if (poolMore || horizonMore) {
    notes.push(
      `Known payees are based on the last ${poolRead} executed pool proposals${poolMore ? " (there are more)" : ""}${kind === "classic" ? ` and the last ${horizonRead} Horizon payments${horizonMore ? " (there are more)" : ""}` : ""}${alsoRead ? `, and ${alsoRead}` : ""}. An address paid before that counts as a first payment.`,
    );
  }
  return { known: uniquePayees(out), notes, unavailable };
}
