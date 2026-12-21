import type {
  AuthorityEvent,
  CoverageGap,
  MovementJson,
  NetworkName,
  Opening,
} from "@motion-carried/core";

/** A treasury the pool keeps books for, as it was registered. */
export interface BookRegistration {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly kind: "smart" | "classic";
  /** The first ledger the books cover. For a treasury registered at creation, a ledger before it existed. */
  readonly fromLedger: number;
  /**
   * Whether the treasury held nothing at `fromLedger`: true only when the pool read the creation
   * transaction (`creationTx`) and it was this treasury's. A statement opens at zero only when this
   * is true; otherwise it needs a stated checkpoint before it can be proved.
   */
  readonly atCreation: boolean;
  /** The verified creation transaction `atCreation` rests on. */
  readonly creationTx?: string;
  readonly registeredAt: number;
  /** A keyed hash of the address that registered it, to count books per address. Never the address. */
  readonly registrant?: string;
}

/** A change to a registration that exists, already authorized by the caller (proof or creation). */
export interface BookRevision {
  /** The new start. Only an earlier one than the current changes the start; the scan then restarts. */
  readonly fromLedger: number;
  readonly atCreation: boolean;
  readonly creationTx?: string;
}

export interface CrossCheck {
  readonly id: "second-rpc" | "effects-vs-events";
  readonly ok: boolean;
  readonly text: string;
  readonly checkedAt: number;
  readonly fromLedger: number;
  readonly toLedger: number;
}

/** Where the sync of one treasury stands. Everything here is written in the same step as the movements it describes. */
export interface BookState {
  readonly registration: BookRegistration;
  /** The last ledger scanned completely; 0 before the first scan. */
  readonly throughLedger: number;
  /** Classic: where Horizon's effects and transactions resume. */
  readonly cursors: { readonly effects?: string; readonly transactions?: string };
  readonly gaps: readonly CoverageGap[];
  readonly authority: readonly AuthorityEvent[];
  /** Effect kinds this program does not understand that touched the account. */
  readonly unknownEffects: readonly string[];
  readonly movements: number;
  /** Set once a classic account's history is seen to begin with its creation. */
  readonly startsAtCreation?: boolean;
  readonly lastSyncAt: number;
  readonly lastError?: string;
  readonly crossChecks: readonly CrossCheck[];
  /** Rises with every write, for ETags. */
  readonly version: number;
}

export interface SyncUpdate {
  /**
   * Where the book stood when the read began. If the registration moved meanwhile (a widening), the
   * position of this update is not applied: it was measured against a start that no longer holds, so
   * applying it would leave a hole between the new start and the old one.
   */
  readonly basedOn?: { readonly throughLedger: number; readonly fromLedger: number };
  readonly movements: readonly MovementJson[];
  readonly throughLedger: number;
  readonly cursors?: { readonly effects?: string; readonly transactions?: string };
  readonly gaps?: readonly CoverageGap[];
  readonly authority?: readonly AuthorityEvent[];
  readonly unknownEffects?: readonly string[];
  readonly startsAtCreation?: boolean;
  readonly crossChecks?: readonly CrossCheck[];
  readonly error?: string;
  readonly now: number;
}

export interface MovementQuery {
  readonly asset?: string;
  /** Return movements after this one in ledger order. */
  readonly after?: string;
  readonly limit: number;
}

/** What the indexer needs from the pool's database. The pool's two stores implement it. */
export interface BooksStore {
  /** Add a treasury, or return the one already registered, unchanged (the first registration stands). */
  registerBook(
    reg: BookRegistration,
  ): Promise<{ readonly state: BookState; readonly created: boolean }>;
  /**
   * Change a registration that exists: an earlier start (the scan restarts; movements already kept
   * are not kept twice) and a verified creation. The caller has checked who may ask.
   */
  reviseBook(network: NetworkName, treasury: string, rev: BookRevision): Promise<BookState>;
  /** How many books were registered by this registrant. */
  /** `activeSince` leaves out books nobody has used since then. */
  countBooksBy(registrant: string, activeSince?: number): Promise<number>;
  getBook(network: NetworkName, treasury: string): Promise<BookState | undefined>;
  /** Treasuries least recently synced first. */
  listBooks(limit: number): Promise<readonly BookState[]>;
  countBooks(): Promise<number>;
  /** Write movements and the new position together; movements already stored are left alone. */
  applySync(network: NetworkName, treasury: string, update: SyncUpdate): Promise<BookState>;
  movementsOf(
    network: NetworkName,
    treasury: string,
    q: MovementQuery,
  ): Promise<readonly MovementJson[]>;
}

export type { Opening };

/** Most movements one treasury may store; past it the books are marked incomplete from there. */
export const MAX_MOVEMENTS_PER_BOOK = 100_000;
/**
 * Past this many stored movements, incoming transfers are folded however large they are (one row
 * per asset, sender and day), so a flood of payments just above the dust line can never use up the
 * room the treasury's own outgoing movements need.
 */
export const SOFT_MOVEMENTS_PER_BOOK = 50_000;
