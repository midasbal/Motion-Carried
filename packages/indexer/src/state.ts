import type { AuthorityEvent, CoverageGap, NetworkName } from "@motion-carried/core";
import type { BookRegistration, BookState, CrossCheck, SyncUpdate } from "./types.js";

/** A book as a database row: the structured parts are JSON text, the rest are plain columns. */
export interface BookRow {
  readonly network: string;
  readonly treasury: string;
  readonly kind: string;
  readonly from_ledger: number | string;
  readonly at_creation: number;
  readonly creation_tx?: string | null;
  readonly registrant?: string | null;
  readonly registered_at: number | string;
  readonly through_ledger: number | string;
  readonly cursors: string;
  readonly gaps: string;
  readonly authority: string;
  readonly unknown_effects: string;
  readonly starts_at_creation: number | null;
  readonly movements: number | string;
  readonly last_sync_at: number | string;
  readonly last_error: string | null;
  readonly cross_checks: string;
  readonly version: number | string;
}

export function stateFromRow(r: BookRow): BookState {
  return {
    registration: {
      network: r.network as NetworkName,
      treasury: r.treasury,
      kind: r.kind as "smart" | "classic",
      fromLedger: Number(r.from_ledger),
      // A flag stored without a verified creation transaction was only ever a claim: it does not count.
      atCreation: Number(r.at_creation) === 1 && typeof r.creation_tx === "string",
      ...(typeof r.creation_tx === "string" ? { creationTx: r.creation_tx } : {}),
      registeredAt: Number(r.registered_at),
      ...(typeof r.registrant === "string" ? { registrant: r.registrant } : {}),
    },
    throughLedger: Number(r.through_ledger),
    cursors: JSON.parse(r.cursors) as BookState["cursors"],
    gaps: JSON.parse(r.gaps) as CoverageGap[],
    authority: JSON.parse(r.authority) as AuthorityEvent[],
    unknownEffects: JSON.parse(r.unknown_effects) as string[],
    movements: Number(r.movements),
    ...(r.starts_at_creation === null
      ? {}
      : { startsAtCreation: Number(r.starts_at_creation) === 1 }),
    lastSyncAt: Number(r.last_sync_at),
    ...(r.last_error === null ? {} : { lastError: r.last_error }),
    crossChecks: JSON.parse(r.cross_checks) as CrossCheck[],
    version: Number(r.version),
  };
}

export const emptyState = (reg: BookRegistration): BookState => ({
  registration: reg,
  throughLedger: 0,
  cursors: {},
  gaps: [],
  authority: [],
  unknownEffects: [],
  movements: 0,
  lastSyncAt: 0,
  crossChecks: [],
  version: 1,
});

/**
 * Add gaps to a list, joining a new one into an old one with the same reason that it overlaps or
 * touches, so a capped or retried read cannot make the list grow without end.
 */
export function mergeGaps(
  have: readonly CoverageGap[],
  added: readonly CoverageGap[],
): CoverageGap[] {
  const out = have.map((g) => ({ ...g }));
  for (const g of added) {
    const same = out.find((x) => x.reason === g.reason && g.from <= x.to + 1 && g.to >= x.from - 1);
    if (same) {
      same.from = Math.min(same.from, g.from);
      same.to = Math.max(same.to, g.to);
    } else out.push({ ...g });
  }
  return out;
}

/**
 * Whether an update was measured against a position the book has since left: another read moved it,
 * or the registration was widened. A stale update changes nothing, its movements included: they are
 * read again from the book's own position by the next read, and storing them twice under another
 * reading's grouping would count them twice.
 */
export const isStale = (s: BookState, u: SyncUpdate): boolean =>
  u.basedOn !== undefined &&
  (u.basedOn.throughLedger !== s.throughLedger ||
    u.basedOn.fromLedger !== s.registration.fromLedger);

/**
 * The state after an update, as a pure step. The position only moves forward and only on a read
 * that succeeded; gaps, authority changes and unknown effects only accumulate; a cross-check
 * replaces the one with the same id.
 */
export function applyUpdate(s: BookState, u: SyncUpdate, movementsNow: number): BookState {
  const failed = u.error !== undefined;
  const stale = isStale(s, u);
  const gaps = stale ? [...s.gaps] : mergeGaps(s.gaps, u.gaps ?? []);
  const seen = new Set(s.authority.map((a) => a.id));
  const authority = [...s.authority, ...(u.authority ?? []).filter((a) => !seen.has(a.id))];
  const unknown = [...new Set([...s.unknownEffects, ...(u.unknownEffects ?? [])])].slice(0, 20);
  const crossChecks = [
    ...s.crossChecks.filter((c) => !(u.crossChecks ?? []).some((n) => n.id === c.id)),
    ...(u.crossChecks ?? []),
  ];
  return {
    registration: s.registration,
    throughLedger: failed || stale ? s.throughLedger : Math.max(s.throughLedger, u.throughLedger),
    cursors: failed || stale ? s.cursors : { ...s.cursors, ...(u.cursors ?? {}) },
    gaps,
    authority,
    unknownEffects: unknown,
    movements: movementsNow,
    ...(s.startsAtCreation !== undefined
      ? { startsAtCreation: s.startsAtCreation }
      : u.startsAtCreation !== undefined
        ? { startsAtCreation: u.startsAtCreation }
        : {}),
    lastSyncAt: u.now,
    ...(failed ? { lastError: u.error as string } : {}),
    crossChecks,
    version: s.version + 1,
  };
}
