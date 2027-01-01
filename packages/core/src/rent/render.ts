import { LEDGERS_PER_DAY } from "../accounts/template.js";
import { short } from "../format.js";
import type { TokenCheck } from "./dependencies.js";
import type { ExtendPlan } from "./extend.js";
import { type ClassicHealth, type ContractHealth, dateOfLedger, stroopsText } from "./health.js";
import type { PricedTx } from "./price.js";
import type { RestorePlan } from "./restore.js";
import type { EntryHealth } from "./types.js";
import { daysText } from "./types.js";

const group = (n: bigint | number): string => n.toLocaleString("en-US");

/** A price in lumens and in stroops. */
export const priceText = (stroops: bigint): string =>
  `${stroopsText(stroops)} (${group(stroops)} stroops)`;

const entriesIn = (n: number): string => `${n} ${n === 1 ? "entry" : "entries"}`;
const txCount = (n: number): string => `${n} ${n === 1 ? "transaction" : "transactions"}`;

function txLines(txs: readonly PricedTx[]): string[] {
  if (txs.length < 2) return [];
  return txs.map(
    (t, i) => `      transaction ${i + 1}: ${entriesIn(t.keys.length)}, ${priceText(t.total)}`,
  );
}

/** Where a screen is read: a page says its own controls first, the command line its commands. */
export type Surface = "command-line" | "web" | "rent-page";

/** What a page points at for an action: the treasury page's link, or the rent page's own section. */
const pageControl = (surface: Surface, rentPageWord: string): string =>
  surface === "rent-page" ? rentPageWord : "Extend or restore rent";

/** The part of the screen that names what each action costs. Always before the entry table. */
export function renderPrices(h: ContractHealth, surface: Surface = "command-line"): string[] {
  const out = ["Prices (from simulation; nothing is sent by this screen):"];
  const ext = h.extend;
  if (ext.error !== undefined) {
    out.push(`  Extend to ${h.horizonDays} days: could not be priced (${ext.error})`);
  } else if (ext.plan) {
    const p = ext.plan;
    if (p.entries.length === 0) {
      out.push(
        `  Extend to ${h.horizonDays} days: nothing to extend, every live entry is already within a day of ${h.horizonDays} days or past it.`,
      );
    } else {
      out.push(
        `  Extend to ${h.horizonDays} days: ${entriesIn(p.entries.length)} in ${txCount(p.txs.length)}, ${priceText(p.total)} (each entry's own price is on its line below; the plan shares the fixed part)`,
        ...txLines(p.txs),
        surface !== "command-line"
          ? `      On this page: ${pageControl(surface, "the Extend part")}, below (anyone can extend; the page's key only pays the rent). Or on the command line: carried extend ${h.subject} --days ${h.horizonDays} --key NAME`
          : `      carried extend ${h.subject} --days ${h.horizonDays} --key NAME   (anyone can extend; the payer only pays the rent)`,
      );
    }
  }
  const res = h.restore;
  if (res.error !== undefined) {
    out.push(`  Restore: could not be priced (${res.error})`);
  } else if (res.plan) {
    const p = res.plan;
    if (p.entries.length === 0) {
      out.push("  Restore: nothing is archived.");
    } else {
      out.push(
        `  Restore: ${entriesIn(p.entries.length)} in ${txCount(p.txs.length)}, ${priceText(p.total)}`,
        ...txLines(p.txs),
        surface !== "command-line"
          ? `      On this page: ${pageControl(surface, "the Restore part")}, below. Or on the command line: carried restore ${h.subject} --key NAME`
          : `      carried restore ${h.subject} --key NAME`,
      );
    }
  }
  return out;
}

function tokenState(t: TokenCheck): string {
  if (t.held === undefined) return "could not be read (see the notes)";
  return t.held ? "balance entry is in the list above" : "none held, so no balance entry";
}

const KIND_WORD = {
  "contract-instance": "instance",
  "contract-code": "code",
  "contract-data": "data",
} as const;

function entryLine(e: EntryHealth, h: ContractHealth): string {
  const each = h.extend.plan?.perEntry?.[e.keyXdr];
  const ends =
    e.liveUntil === undefined
      ? ""
      : `  ends ${dateOfLedger(e.liveUntil, { ledger: h.ledger, ms: h.readAt, ledgerSeconds: h.ledgerSeconds })}`;
  const left =
    e.daysLeft === undefined
      ? "-"
      : `${daysText(e.daysLeft)} days (${group(e.ledgersLeft ?? 0)} ledgers)`;
  const state = e.state === "expiring" ? "expiring soon" : e.state;
  const who = e.address ?? e.codeHash ?? "";
  return `  ${e.label.padEnd(34)} ${KIND_WORD[e.kind].padEnd(9)} ${state.padEnd(14)} ${left}${ends}  ${short(who)}${each === undefined ? "" : `  extend: ${stroopsText(each)}`}`;
}

/** The whole screen for a contract or treasury. */
export function renderHealth(h: ContractHealth, surface: Surface = "command-line"): string {
  // A page says its own control before the command: the verdict names the command only for the line's own reader.
  const verdict =
    surface !== "command-line"
      ? h.verdict.line.replace(
          /\(carried restore (\S+) --key NAME\)/,
          `(on this page: ${pageControl(surface, "the Restore part")}; or on the command line: carried restore $1 --key NAME)`,
        )
      : h.verdict.line;
  const l: string[] = [
    verdict,
    "",
    `${h.smart ? "Treasury" : "Contract"} ${h.subject} on the ${h.network}, read at ledger ${group(h.ledger)} (a day is ${group(LEDGERS_PER_DAY)} ledgers). An entry's rent runs out when its time to live does; then it is archived until someone restores it.`,
    "",
    ...renderPrices(h, surface),
    "",
    `Entries (${h.entries.length}):`,
    ...h.entries.map((e) => entryLine(e, h)),
  ];
  if (h.smart) {
    l.push("", "Balance entries (the treasury's holding in each token, which has its own rent):");
    for (const t of h.tokens) l.push(`  ${t.label.padEnd(34)} ${tokenState(t)}`);
    l.push(
      "  A token not listed here was not checked: name it with --token ASSET (a contract address or CODE:ISSUER), or add what the pool's books show with --pool-tokens.",
    );
    l.push("", "Rule expiries:");
    if (h.ruleExpiries.length === 0)
      l.push("  No rule has ended or ends within its governance warning window.");
    for (const f of h.ruleExpiries) l.push(`  ${f.severity.toUpperCase().padEnd(7)} ${f.message}`);
    l.push("", "Pinned code:");
    for (const p of h.pins) l.push(`  ${p.ok ? "ok     " : "WARNING"} ${p.message}`);
  }
  if (h.notes.length > 0) l.push("", ...h.notes.map((n) => `Note: ${n}`));
  l.push(
    "",
    `The network keeps an entry at most ${group(h.settings.maxEntryTtl)} ledgers (${Math.floor((h.settings.maxEntryTtl - 1) / LEDGERS_PER_DAY)} days); a restored entry gets ${(h.settings.minPersistentTtl / LEDGERS_PER_DAY).toFixed(0)} days.`,
  );
  return l.join("\n");
}

/** The whole screen for a classic account. */
export function renderClassicHealth(h: ClassicHealth): string {
  const s = h.subentries;
  const units = 2 + s.total + h.sponsoring - h.sponsored;
  return [
    h.verdict.line,
    "",
    `Account ${h.account} on the ${h.network}. A classic account has no rent: nothing to extend or restore. What it has is a reserve, a minimum balance that grows with every signer, trust line, offer and data entry.`,
    "",
    `Reserve (one unit is ${stroopsText(h.baseReserve)}):`,
    `  Balance             ${stroopsText(h.balance)}`,
    `  Minimum balance     ${stroopsText(h.minimumBalance)}  (2 + ${s.total} subentries + ${h.sponsoring} sponsoring - ${h.sponsored} sponsored = ${units} units)`,
    `  Open offers promise ${stroopsText(h.sellingLiabilities)}`,
    `  Spendable           ${stroopsText(h.spendable)}`,
    "",
    `Subentries: ${s.total} in all: ${s.signers} signers, ${s.trustlines} trust lines, ${s.data} data entries, ${s.offersAndOther} offers or other.`,
    `Sponsorship: sponsoring ${h.sponsoring} entries for others, ${h.sponsored} of its own sponsored by others.`,
  ].join("\n");
}

const replacer = (_k: string, v: unknown): unknown => (typeof v === "bigint" ? v.toString() : v);

const planJson = (p: ExtendPlan | RestorePlan | undefined): unknown =>
  p === undefined
    ? undefined
    : {
        ...p,
        txs: p.txs.map(({ data: _d, ...t }) => t),
      };

/** The health screen as plain data for --json: bigints as strings, no transaction resources. */
export function healthJson(h: ContractHealth | ClassicHealth): unknown {
  if (h.kind === "classic") return JSON.parse(JSON.stringify(h, replacer));
  return JSON.parse(
    JSON.stringify(
      {
        ...h,
        extend: { ...h.extend, plan: planJson(h.extend.plan) },
        restore: { ...h.restore, plan: planJson(h.restore.plan) },
      },
      replacer,
    ),
  );
}
