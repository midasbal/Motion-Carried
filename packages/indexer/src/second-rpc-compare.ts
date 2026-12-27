import { FOLD_LEDGERS, FOLD_PREFIX, type MovementJson } from "@motion-carried/core";

/** The most movement differences a sentence names; the rest are counted. */
export const MOST_DIFFERENCES_SAID = 3;

/** What one pass over the movements of two nodes found. */
export interface MovementComparison {
  /** How many movements the second node's answer holds that the books were compared with. */
  readonly compared: number;
  readonly onlyMine: number;
  readonly onlyTheirs: number;
  /** One sentence per movement that is on both sides and differs. */
  readonly differences: readonly string[];
  /** One sentence per asset and day whose incoming transfers add up differently. */
  readonly totals: readonly string[];
  /** Asset and day groups that were not compared, each with its reason, for the "not compared" sentence. */
  readonly skipped: readonly string[];
}

/** One movement against the other: amount, asset, kind, counterparty and muxed id. */
export function movementDifference(mine: MovementJson, theirs: MovementJson): string | undefined {
  const same = (x: string | undefined, y: string | undefined): boolean => (x ?? "") === (y ?? "");
  const where = `movement ${mine.id}`;
  if (mine.delta !== theirs.delta)
    return `${where} has a different amount: ${mine.delta} base units here, ${theirs.delta} there`;
  if (mine.asset !== theirs.asset)
    return `${where} is of a different asset: ${mine.asset} here, ${theirs.asset} there`;
  if (mine.kind !== theirs.kind)
    return `${where} is a different kind of movement: ${mine.kind} here, ${theirs.kind} there`;
  if (!same(mine.counterparty, theirs.counterparty))
    return `${where} has a different counterparty: ${mine.counterparty ?? "none"} here, ${theirs.counterparty ?? "none"} there`;
  if (!same(mine.muxedId, theirs.muxedId))
    return `${where} has a different muxed id: ${mine.muxedId ?? "none"} here, ${theirs.muxedId ?? "none"} there`;
  return undefined;
}

const dayOf = (m: MovementJson): number => Math.floor(m.ledger / FOLD_LEDGERS);
const isIncoming = (m: MovementJson): boolean => m.kind === "transfer" && BigInt(m.delta) > 0n;
const groupKey = (m: MovementJson): string => `${m.asset}|${dayOf(m)}`;

/**
 * Compare the books' movements with a second node's, over the ledgers `lo` to `hi` that both cover.
 *
 * The books fold incoming transfers (many tiny ones from one sender, or all of them once a book is
 * full) into one row that carries their count and exact total, and they keep none of the transfers of
 * a token contract that is not proved; the second node reports every transfer one by one. So wherever
 * the books hold a folded row, the incoming transfers of that asset on that ledger day are compared as
 * a count and a total, and every other movement one by one, by id, amount, asset, kind, counterparty
 * and muxed id. A real difference still shows: a movement only on one side, a changed amount, a
 * different count or total of folded transfers.
 *
 * A day the range cuts into is not compared as a group (the books' folded row may stand for
 * transfers outside the range), and neither is the day of `hi` when the second node has not reached
 * the end of the books; both are named in `skipped`.
 */
export function compareMovements(
  stored: readonly MovementJson[],
  theirsAll: readonly MovementJson[],
  range: {
    readonly lo: number;
    readonly hi: number;
    /** The ledgers the book itself covers: a folded row stands for a day's transfers inside them. */
    readonly booksFrom: number;
    readonly booksThrough: number;
  },
  isProved: (asset: string) => boolean,
): MovementComparison {
  const inRange = (m: MovementJson): boolean => m.ledger >= range.lo && m.ledger <= range.hi;
  const mine = stored.filter((m) => m.source === "events" && inRange(m));
  // Transfers of an unproved token contract are not kept by the books, so they are not compared either.
  const theirs = theirsAll.filter((m) => inRange(m) && isProved(m.asset));
  const folded = new Set(mine.filter((m) => m.id.startsWith(FOLD_PREFIX)).map(groupKey));
  const skipped: string[] = [];
  const grouped = new Set<string>();
  for (const key of folded) {
    const [asset, day] = key.split("|") as [string, string];
    const dayStart = Number(day) * FOLD_LEDGERS;
    const cutAtStart = Math.max(dayStart, range.booksFrom) < range.lo;
    const cutAtEnd =
      range.hi < range.booksThrough &&
      Math.min(dayStart + FOLD_LEDGERS - 1, range.booksThrough) > range.hi;
    if (cutAtStart || cutAtEnd) {
      skipped.push(
        `the incoming ${asset} transfers of the ledger day starting at ${dayStart} (${
          cutAtStart ? "the range starts inside that day" : "the second RPC had not reached its end"
        })`,
      );
      // Neither side's incoming transfers of that day are compared one by one either: the books hold them folded.
      continue;
    }
    grouped.add(key);
  }
  const inGroup = (m: MovementJson): boolean => isIncoming(m) && folded.has(groupKey(m));
  const single = (list: readonly MovementJson[]): MovementJson[] => list.filter((m) => !inGroup(m));
  const mineSingle = new Map(single(mine).map((m) => [m.id, m] as const));
  const theirsSingle = new Map(single(theirs).map((m) => [m.id, m] as const));
  const differences: string[] = [];
  for (const [id, m] of mineSingle) {
    const t = theirsSingle.get(id);
    const d = t ? movementDifference(m, t) : undefined;
    if (d) differences.push(d);
  }
  const totals: string[] = [];
  const sum = (list: readonly MovementJson[], key: string, counted: boolean) => {
    let delta = 0n;
    let count = 0;
    for (const m of list) {
      if (!isIncoming(m) || groupKey(m) !== key) continue;
      delta += BigInt(m.delta);
      count += counted ? (m.folded ?? 1) : 1;
    }
    return { delta, count };
  };
  for (const key of grouped) {
    const a = sum(mine, key, true);
    const b = sum(theirs, key, false);
    if (a.delta !== b.delta || a.count !== b.count) {
      const [asset, day] = key.split("|") as [string, string];
      totals.push(
        `the incoming ${asset} transfers of the ledger day starting at ${Number(day) * FOLD_LEDGERS} are ${a.count} totalling ${a.delta} base units here and ${b.count} totalling ${b.delta} there`,
      );
    }
  }
  return {
    compared:
      theirsSingle.size + theirs.filter((m) => isIncoming(m) && grouped.has(groupKey(m))).length,
    onlyMine: [...mineSingle.keys()].filter((id) => !theirsSingle.has(id)).length,
    onlyTheirs: [...theirsSingle.keys()].filter((id) => !mineSingle.has(id)).length,
    differences,
    totals,
    skipped,
  };
}

/**
 * Whether two node addresses are one node: the scheme, host (any case), default port and the path
 * without trailing slashes and the query are compared, so "https://Node.example/" and
 * "https://node.example" are one node, and a second RPC is never counted as different from the first
 * by a spelling.
 */
export function sameNode(a: string, b: string): boolean {
  const key = (u: string): string => {
    try {
      const x = new URL(u);
      return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, "")}${x.search}`;
    } catch {
      return u.trim().replace(/\/+$/, "").toLowerCase();
    }
  };
  return key(a) === key(b);
}

/**
 * Where a node is, for a sentence every reader of a book sees: its host only. A node's address can
 * carry a key in its path, its query or a user name, and none of that is said.
 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || "an address that could not be read";
  } catch {
    return "an address that could not be read";
  }
}
