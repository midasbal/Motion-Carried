import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";
import { defaultDustAtMost } from "./statement.js";
import type { AssetKey, Movement } from "./types.js";

/** About one day of ledgers: the span dust from one sender is folded over. */
export const FOLD_LEDGERS = 17_280;

const isDust = (m: Movement, dustAt: (asset: AssetKey, decimals: number) => bigint): boolean =>
  m.kind === "transfer" && m.delta > 0n && m.delta <= dustAt(m.asset, 7);

function rowOf(
  group: readonly Movement[],
  scanFrom: number | string,
  day: number,
  who: string | undefined,
): Movement {
  const last = group[group.length - 1] as Movement;
  const first = group[0] as Movement;
  const id = `fold:${toHex(sha256(utf8(`${scanFrom}|${first.asset}|${who ?? ""}|${day}`))).slice(0, 24)}`;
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
  };
}

export interface Folded {
  readonly movements: Movement[];
  /** Set when even folded the movements do not fit: the first ledger left out. */
  readonly droppedFrom?: number;
}

/**
 * Make one read's movements fit a book. Tiny incoming transfers (dust) are anyone's to send, so a
 * flood of them is folded: one row per asset, sender and day, carrying the count and the exact
 * total, so sums and the proof are unchanged and the rows stay few. If the book still has less room
 * than the movements, dust is folded harder (one row per asset and day, sender dropped) before
 * anything real is left out; what cannot fit is left out by whole ledgers, never half of one.
 *
 * A row's id comes from where the read began (`scanFrom`), which is fixed by where the book
 * stood, so reading the same data again gives the same rows and stores nothing twice.
 */
export function foldToFit(
  movements: readonly Movement[],
  opts: {
    readonly room: number;
    /** Names where the read began (a ledger, or a classic read's cursors) so the same read gives the same ids. */
    readonly scanFrom: number | string;
    readonly dustAt?: (asset: AssetKey, decimals: number) => bigint;
  },
): Folded {
  const dustAt = opts.dustAt ?? defaultDustAtMost;
  const real: Movement[] = [];
  const groups = new Map<string, Movement[]>();
  for (const m of movements) {
    if (!isDust(m, dustAt)) {
      real.push(m);
      continue;
    }
    const key = `${m.asset}|${m.counterparty ?? ""}|${Math.floor(m.ledger / FOLD_LEDGERS)}`;
    const g = groups.get(key);
    if (g) g.push(m);
    else groups.set(key, [m]);
  }
  const out: Movement[] = [...real];
  for (const [key, g] of groups) {
    const [, who, day] = key.split("|");
    if (g.length === 1) out.push(g[0] as Movement);
    else out.push(rowOf(g, opts.scanFrom, Number(day), who || undefined));
  }
  if (out.length <= opts.room) return { movements: out };
  // Harder: fold all dust of an asset and day together, whoever sent it.
  const hard = new Map<string, Movement[]>();
  const rest: Movement[] = [];
  for (const m of out) {
    if (!isDust(m, dustAt) && m.folded === undefined) rest.push(m);
    else {
      const key = `${m.asset}|${Math.floor(m.ledger / FOLD_LEDGERS)}`;
      const g = hard.get(key);
      if (g) g.push(m);
      else hard.set(key, [m]);
    }
  }
  const tighter: Movement[] = [...rest];
  for (const [key, g] of hard) {
    const day = Number(key.split("|")[1]);
    tighter.push(g.length === 1 ? (g[0] as Movement) : rowOf(g, opts.scanFrom, day, undefined));
  }
  if (tighter.length <= opts.room) return { movements: tighter };
  // Real movements beyond the room: keep whole ledgers, oldest first.
  const ordered = [...tighter].sort((a, b) => a.ledger - b.ledger || (a.id < b.id ? -1 : 1));
  const kept: Movement[] = [];
  let i = 0;
  while (i < ordered.length) {
    const ledger = (ordered[i] as Movement).ledger;
    let j = i;
    while (j < ordered.length && (ordered[j] as Movement).ledger === ledger) j++;
    if (kept.length + (j - i) > opts.room) return { movements: kept, droppedFrom: ledger };
    kept.push(...ordered.slice(i, j));
    i = j;
  }
  return { movements: kept };
}
