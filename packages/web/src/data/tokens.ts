import {
  isStoredReadToken,
  READ_TOKENS_FORMAT,
  type StoredReadToken,
  type TokenScope,
  usableReadTokens,
  withoutReadTokens,
  withReadToken,
} from "@motion-carried/core";

/** The part of the Web Storage API the store uses, so a test can hand it a plain object. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** One key in both storages. */
export const TOKEN_KEY = "motion-carried-read-tokens";

/** A token this browser holds and where: for good in this browser's local storage, or for this tab only. */
export interface HeldToken extends StoredReadToken {
  readonly where: "browser" | "tab";
}

/** What names one held token without carrying its secret. */
export type TokenRef = Pick<HeldToken, "where" | "pool" | "network" | "treasury" | "id">;

const UNREADABLE =
  "The read tokens saved in this browser could not be read. Nothing in them was changed. Clear this site's stored data in the browser's settings to start again.";

/**
 * The read tokens of this browser: local storage keeps them until removed, session storage only
 * for the tab. The list has the shape of the command line's read-tokens.json, so a token means the
 * same thing in both. A token is a bearer secret and every script of this page can read it; the
 * page's Content-Security-Policy is what keeps other scripts out.
 */
export class TokenStore {
  constructor(
    private readonly local: KeyValueStore,
    private readonly session: KeyValueStore,
  ) {}

  private read(store: KeyValueStore): StoredReadToken[] {
    const text = store.getItem(TOKEN_KEY);
    if (text === null) return [];
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(UNREADABLE);
    }
    const list = (json as { tokens?: unknown } | null)?.tokens;
    if (!Array.isArray(list) || !list.every(isStoredReadToken)) throw new Error(UNREADABLE);
    return list;
  }

  private write(store: KeyValueStore, tokens: readonly StoredReadToken[]): void {
    if (tokens.length === 0) store.removeItem(TOKEN_KEY);
    else
      store.setItem(TOKEN_KEY, JSON.stringify({ format: READ_TOKENS_FORMAT, version: 1, tokens }));
  }

  /** Every token held, newest first. Throws a plain sentence when what is stored cannot be read. */
  list(): HeldToken[] {
    return [
      ...this.read(this.local).map((t): HeldToken => ({ ...t, where: "browser" })),
      ...this.read(this.session).map((t): HeldToken => ({ ...t, where: "tab" })),
    ].sort((a, b) => b.issuedAt - a.issuedAt);
  }

  /** The tokens to send with a read: in scope, unexpired, newest first. Never throws; unreadable storage sends none. */
  tokensFor(scope: TokenScope, now: number): string[] {
    try {
      return usableReadTokens(this.list(), scope, now).map((t) => t.token);
    } catch {
      return [];
    }
  }

  /** Keep a token in this browser, or for this tab only; the same token is never kept in both. */
  keep(entry: StoredReadToken, tabOnly: boolean, now: number): void {
    const [into, other] = tabOnly ? [this.session, this.local] : [this.local, this.session];
    const here = this.read(into);
    const there = this.read(other);
    this.write(into, withReadToken(here, entry, now));
    const scope = { pool: entry.pool, network: entry.network, treasury: entry.treasury };
    this.write(other, withoutReadTokens(there, scope, entry.id));
  }

  /** Forget one token. */
  remove(held: TokenRef): void {
    const store = held.where === "browser" ? this.local : this.session;
    const scope = { pool: held.pool, network: held.network, treasury: held.treasury };
    this.write(store, withoutReadTokens(this.read(store), scope, held.id));
  }
}

/** A storage the browser may refuse (private windows, blocked site data): using it says so in a sentence. */
export function storageOrRefusal(get: () => KeyValueStore): KeyValueStore {
  const refuse = (): never => {
    throw new Error(
      "This browser does not let the page keep data, so nothing can be saved here: not a read token, not the note of a sent transaction.",
    );
  };
  try {
    return get();
  } catch {
    return { getItem: () => null, setItem: refuse, removeItem: () => undefined };
  }
}
