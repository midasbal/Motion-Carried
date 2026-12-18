import type { AuthorityEvent, CoverageGap, NetworkName } from "@motion-carried/core";
import type { BookRegistration, BookState, CrossCheck, SyncUpdate } from "./types.js";

/** A book as a database row: the structured parts are JSON text, the rest are plain columns. */
export interface BookRow {
  readonly network: string;
  readonly treasury: string;
  readonly kind: string;
  readonly from_ledger: number | string;
  readonly at_creation: number;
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
      atCreation: Number(r.at_creation) === 1,
      registeredAt: Number(r.registered_at),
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

const sameGap = (a: CoverageGap, b: CoverageGap): boolean =>
  a.from === b.from && a.to === b.to && a.reason === b.reason;

/**
 * The state after an update, as a pure step. The position only moves forward and only on a read
 * that succeeded; gaps, authority changes and unknown effects only accumulate; a cross-check
 * replaces the one with the same id.
 */
export function applyUpdate(s: BookState, u: SyncUpdate, movementsNow: number): BookState {
  const failed = u.error !== undefined;
  const gaps = [...s.gaps];
  for (const g of u.gaps ?? []) if (!gaps.some((x) => sameGap(x, g))) gaps.push(g);
  const seen = new Set(s.authority.map((a) => a.id));
  const authority = [...s.authority, ...(u.authority ?? []).filter((a) => !seen.has(a.id))];
  const unknown = [...new Set([...s.unknownEffects, ...(u.unknownEffects ?? [])])].slice(0, 20);
  const crossChecks = [
    ...s.crossChecks.filter((c) => !(u.crossChecks ?? []).some((n) => n.id === c.id)),
    ...(u.crossChecks ?? []),
  ];
  return {
    registration: s.registration,
    throughLedger: failed ? s.throughLedger : Math.max(s.throughLedger, u.throughLedger),
    cursors: failed ? s.cursors : { ...s.cursors, ...(u.cursors ?? {}) },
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
