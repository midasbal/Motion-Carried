import { FOLD_PREFIX, type MovementJson, type NetworkName } from "@motion-carried/core";
import { applyUpdate, emptyState, isStale } from "./state.js";
import type {
  BookRegistration,
  BookRevision,
  BookState,
  BooksStore,
  MovementQuery,
  SyncUpdate,
} from "./types.js";

/** A books store in memory, for tests of the sync engine and for running a single read without a database. */
export class MemoryBooks implements BooksStore {
  private readonly books = new Map<string, BookState>();
  private readonly rows = new Map<string, Map<string, MovementJson>>();
  private readonly key = (n: string, t: string): string => `${n} ${t}`;

  async registerBook(reg: BookRegistration): Promise<{ state: BookState; created: boolean }> {
    const k = this.key(reg.network, reg.treasury);
    const have = this.books.get(k);
    if (have) return { state: have, created: false };
    const state = emptyState(reg);
    this.books.set(k, state);
    this.rows.set(k, new Map());
    return { state, created: true };
  }

  async reviseBook(network: NetworkName, treasury: string, rev: BookRevision): Promise<BookState> {
    const k = this.key(network, treasury);
    const state = this.books.get(k);
    if (!state) throw new Error("This treasury is not registered.");
    const widen =
      state.registration.kind === "smart" && rev.fromLedger < state.registration.fromLedger;
    // A widened book is read again from its new start, which folds these transfers afresh.
    const rows = this.rows.get(k);
    if (widen && rows) {
      for (const id of [...rows.keys()]) if (id.startsWith(FOLD_PREFIX)) rows.delete(id);
    }
    const next: BookState = {
      ...state,
      registration: {
        ...state.registration,
        fromLedger: widen ? rev.fromLedger : state.registration.fromLedger,
        atCreation: rev.atCreation || state.registration.atCreation,
        ...(rev.creationTx ? { creationTx: rev.creationTx } : {}),
      },
      ...(widen ? { throughLedger: 0, gaps: [], movements: rows?.size ?? state.movements } : {}),
      version: state.version + 1,
    };
    this.books.set(k, next);
    return next;
  }

  async countBooksBy(registrant: string): Promise<number> {
    return [...this.books.values()].filter((b) => b.registration.registrant === registrant).length;
  }

  async getBook(network: NetworkName, treasury: string): Promise<BookState | undefined> {
    return this.books.get(this.key(network, treasury));
  }

  async listBooks(limit: number): Promise<readonly BookState[]> {
    return [...this.books.values()].sort((a, b) => a.lastSyncAt - b.lastSyncAt).slice(0, limit);
  }

  async countBooks(): Promise<number> {
    return this.books.size;
  }

  async applySync(network: NetworkName, treasury: string, u: SyncUpdate): Promise<BookState> {
    const k = this.key(network, treasury);
    const state = this.books.get(k);
    const rows = this.rows.get(k);
    if (!state || !rows) throw new Error("This treasury is not registered.");
    if (!isStale(state, u)) for (const m of u.movements) if (!rows.has(m.id)) rows.set(m.id, m);
    const next = applyUpdate(state, u, rows.size);
    this.books.set(k, next);
    return next;
  }

  async movementsOf(
    network: NetworkName,
    treasury: string,
    q: MovementQuery,
  ): Promise<readonly MovementJson[]> {
    const rows = [...(this.rows.get(this.key(network, treasury))?.values() ?? [])]
      .filter((m) => !q.asset || m.asset === q.asset)
      .sort((a, b) => a.ledger - b.ledger || (a.id < b.id ? -1 : 1));
    const from = q.after ? rows.findIndex((m) => m.id === q.after) + 1 : 0;
    return rows.slice(from, from + q.limit);
  }
}
