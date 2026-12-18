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
   * Whether the treasury held nothing at `fromLedger` (it was created then). A statement opens at zero
   * only when this is true; otherwise it needs a stated checkpoint before it can be proved.
   */
  readonly atCreation: boolean;
  readonly registeredAt: number;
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
  /** Add a treasury, or return the one already registered (the first registration stands). */
  registerBook(
    reg: BookRegistration,
  ): Promise<{ readonly state: BookState; readonly created: boolean }>;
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
