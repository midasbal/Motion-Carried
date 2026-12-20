import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";
import { byLedgerOrder, defaultDustAtMost } from "./statement.js";
import { type AssetKey, type Movement, STELLAR_DECIMALS } from "./types.js";

/** About one day of ledgers: the span incoming transfers from one sender are folded over. */
export const FOLD_LEDGERS = 17_280;

/** Every folded row's id starts with this, so a store can tell them from movements that were read one by one. */
export const FOLD_PREFIX = "fold:";

/** The dust threshold of an asset in base units, given the decimals known for it (seven when none are). */
export type DustLine = (asset: AssetKey, decimals: number) => bigint;

const isIncoming = (m: Movement): boolean => m.kind === "transfer" && m.delta > 0n;

const dayOf = (m: Movement): number => Math.floor(m.ledger / FOLD_LEDGERS);

/**
 * One row for a group of incoming transfers. The id comes from the group's own first movement, so
 * the same transfers read again by a later or a racing read give the same row, and a book that is
 * written twice stores it once.
 */
function rowOf(
  group: readonly Movement[],
  day: number,
  who: string | undefined,
  aboveDust: (m: Movement) => boolean,
): Movement {
  const ordered = [...group].sort(byLedgerOrder);
  const first = ordered[0] as Movement;
  const last = ordered[ordered.length - 1] as Movement;
  const id = `${FOLD_PREFIX}${toHex(sha256(utf8(`${first.asset}|${who ?? ""}|${day}|${first.id}`))).slice(0, 24)}`;
  const bulk = group.some(aboveDust);
  return {
    id,
    source: first.source,
    ledger: last.ledger,
    closedAt: last.closedAt,
    txHash: last.txHash,
    asset: first.asset,
    delta: group.reduce((a, m) => a + m.delta, 0n),
    kind: "transfer",
    ...(who ? { counterparty: who } : {}),
    folded: group.reduce((a, m) => a + (m.folded ?? 1), 0),
    ...(bulk ? { bulk: true as const } : {}),
  };
}

export interface Folded {
  readonly movements: Movement[];
  /** Set when even folded the movements do not fit: the first ledger left out. */
  readonly droppedFrom?: number;
  /** How many movements were left out (a folded row counts as the transfers it stands for). */
  readonly dropped: number;
}

/** Group incoming transfers by asset and day, and by sender too unless `bySender` is off, and fold each group of more than one. */
function foldIncoming(
  incoming: readonly Movement[],
  bySender: boolean,
  aboveDust: (m: Movement) => boolean,
): Movement[] {
  const groups = new Map<string, Movement[]>();
  for (const m of incoming) {
    const who = bySender ? (m.counterparty ?? "") : "";
    const key = `${m.asset}|${who}|${dayOf(m)}`;
    const g = groups.get(key);
    if (g) g.push(m);
    else groups.set(key, [m]);
  }
  const out: Movement[] = [];
  for (const [key, g] of groups) {
    if (g.length === 1) out.push(g[0] as Movement);
    else {
      const [, who, day] = key.split("|");
      out.push(rowOf(g, Number(day), who || undefined, aboveDust));
    }
  }
  return out;
}

/**
 * Make one read's movements fit a book. Incoming transfers are anyone's to send, so a flood of them
 * is folded into one row per asset, sender and day that carries the count and the exact total, and
 * every sum and the proof stay unchanged. Tiny ones (dust) are folded first; when the book is past
 * its soft limit (`noiseRoom`) every incoming transfer is folded however large, and when even
 * that does not fit (`room`) they are folded harder, one row per asset and day. Outgoing movements,
 * fees, trades and everything else that moves the treasury's own balance are kept before any of
 * that is touched. Only what still cannot fit is left out, by whole ledgers and never half of one,
 * and it is counted so the books can say exactly what is missing and from where.
 */
export function foldToFit(
  movements: readonly Movement[],
  opts: {
    /** Rows the book can still take in all. */
    readonly room: number;
    /** Rows incoming transfers may still take before they are all folded (the book's soft limit). */
    readonly noiseRoom: number;
    readonly dustAt?: DustLine;
    /** Decimals of token contracts when they were read; every other asset has seven. */
    readonly decimals?: Readonly<Record<AssetKey, number>>;
  },
): Folded {
  const dustAt = opts.dustAt ?? defaultDustAtMost;
  const threshold = (m: Movement): bigint =>
    dustAt(m.asset, opts.decimals?.[m.asset] ?? STELLAR_DECIMALS);
  const own = movements.filter((m) => !isIncoming(m));
  const incoming = movements.filter(isIncoming);
  // A row that stands for tiny transfers only is dust; one that took in anything larger is not.
  const aboveDust = (m: Movement): boolean =>
    m.bulk === true || (m.folded === undefined && m.delta > threshold(m));
  const tiny = incoming.filter((m) => !aboveDust(m));
  const large = incoming.filter(aboveDust);
  // Dust is always folded; larger transfers are kept as they are while the book has soft room.
  let noise = [...foldIncoming(tiny, true, aboveDust), ...large];
  if (noise.length > opts.noiseRoom) noise = foldIncoming(noise, true, aboveDust);
  if (own.length + noise.length > opts.room) noise = foldIncoming(noise, false, aboveDust);
  const out = [...own, ...noise];
  if (out.length <= opts.room) return { movements: out, dropped: 0 };
  // Real movements beyond the room: keep whole ledgers, oldest first.
  const ordered = out.sort(byLedgerOrder);
  const kept: Movement[] = [];
  let i = 0;
  while (i < ordered.length) {
    const ledger = (ordered[i] as Movement).ledger;
    let j = i;
    while (j < ordered.length && (ordered[j] as Movement).ledger === ledger) j++;
    if (kept.length + (j - i) > opts.room) {
      const dropped = ordered.slice(i).reduce((n, m) => n + (m.folded ?? 1), 0);
      return { movements: kept, droppedFrom: ledger, dropped };
    }
    kept.push(...ordered.slice(i, j));
    i = j;
  }
  return { movements: kept, dropped: 0 };
}
