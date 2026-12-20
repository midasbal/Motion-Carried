import { Asset, StrKey } from "@stellar/stellar-sdk";
import type { NetworkName } from "../network.js";

/**
 * An asset as the books name it: `native`, `CODE:ISSUER`, `contract:C...` (a token contract that
 * is not shown to be a Stellar Asset Contract) or `pool:HEX` (shares of a liquidity pool).
 */
export type AssetKey = string;

export type MovementKind =
  | "transfer"
  | "mint"
  | "burn"
  | "clawback"
  | "fee"
  | "account-created"
  | "trade"
  | "pool"
  | "other";

/** Where a movement was read from: contract events (the RPC window) or Horizon effects (full history). */
export type MovementSource = "events" | "effects";

/**
 * One change of the treasury's balance of one asset. `id` sorts in ledger order (a transaction
 * order number and an event number follow the ledger), and is unique within its source.
 */
export interface Movement {
  readonly id: string;
  readonly source: MovementSource;
  readonly ledger: number;
  /** Unix seconds the ledger closed. */
  readonly closedAt: number;
  readonly txHash: string;
  readonly asset: AssetKey;
  /** Signed change in base units: positive when the treasury received. */
  readonly delta: bigint;
  readonly kind: MovementKind;
  /** The other side, when there is one: a G, C, M, claimable balance (B) or pool (L) address. */
  readonly counterparty?: string;
  /** The muxed id of a payment to an M address, when the event carries one. */
  readonly muxedId?: string;
  /** The token contract that emitted the event (events only). */
  readonly token?: string;
  /**
   * Set on a row that stands for this many tiny incoming transfers from one sender (see `dust` in
   * a statement): the books fold a flood of dust into one row per sender and day, with every unit
   * still in the sum, so a stranger cannot fill a book with it.
   */
  readonly folded?: number;
  /**
   * Set on a folded row that includes incoming transfers above the dust line. They were folded
   * because the book was filling up, not because they were tiny, so the row is not dust.
   */
  readonly bulk?: true;
}

/** A movement as it travels in JSON: the amount is a decimal string of base units. */
export interface MovementJson {
  readonly id: string;
  readonly source: MovementSource;
  readonly ledger: number;
  readonly closedAt: number;
  readonly txHash: string;
  readonly asset: AssetKey;
  readonly delta: string;
  readonly kind: MovementKind;
  readonly counterparty?: string;
  readonly muxedId?: string;
  readonly token?: string;
  readonly folded?: number;
  readonly bulk?: true;
}

export const movementToJson = (m: Movement): MovementJson => ({ ...m, delta: m.delta.toString() });
export const movementFromJson = (m: MovementJson): Movement => ({ ...m, delta: BigInt(m.delta) });

/** Ledgers the books know nothing about, with the reason. Never patched over. */
export interface CoverageGap {
  readonly from: number;
  readonly to: number;
  readonly reason: string;
}

/** What the movements cover: from which ledger, through which, and what is missing in between. */
export interface Coverage {
  /** First ledger the movements are meant to cover (the registration or creation ledger). */
  readonly fromLedger: number;
  /** Last ledger scanned completely. */
  readonly throughLedger: number;
  readonly gaps: readonly CoverageGap[];
}

/**
 * Balances at the end of `ledger`. Zero at creation is `{ledger: creation - 1, balances: {}}`; a
 * checkpoint a person states for an older treasury has the same shape and is labelled stated.
 */
export interface Opening {
  readonly ledger: number;
  /** Base units per asset; an asset that is missing was zero. */
  readonly balances: Readonly<Record<AssetKey, string>>;
  /**
   * `creation`: the treasury's creation transaction was read from the chain (zero then). `stated`: a
   * person gave the balances. `unknown`: neither, so the opening is not known and nothing can be proved.
   */
  readonly kind: "creation" | "stated" | "unknown";
  /**
   * The transaction that created the treasury, when `kind` is `creation` and it is known: a smart
   * treasury's deployment, so a verifier can read it from the chain again.
   */
  readonly creationTx?: string;
  /**
   * Set when the opening at creation was taken from the pool that kept the books and could not be
   * shown from the chain here (a smart treasury's creation is only on the RPC for about a week).
   */
  readonly fromPool?: true;
}

export interface AssetMeta {
  readonly code: string;
  readonly issuer?: string;
  readonly contract?: string;
  readonly decimals: number;
  /** For `contract:` assets: whether the contract is shown to be the asset's own contract. */
  readonly verifiedContract?: boolean;
}

export const STELLAR_DECIMALS = 7;

export function assetMeta(key: AssetKey, decimals?: number): AssetMeta {
  if (key === "native") return { code: "XLM", decimals: STELLAR_DECIMALS };
  if (key.startsWith("contract:")) {
    return { code: "token", contract: key.slice(9), decimals: decimals ?? STELLAR_DECIMALS };
  }
  if (key.startsWith("pool:")) return { code: "pool shares", decimals: STELLAR_DECIMALS };
  const [code = key, issuer] = key.split(":");
  return { code, ...(issuer ? { issuer } : {}), decimals: STELLAR_DECIMALS };
}

/** The contract address of a classic asset's Stellar Asset Contract. */
export function sacContractOf(key: AssetKey, passphrase: string): string | undefined {
  try {
    if (key === "native") return Asset.native().contractId(passphrase);
    const [code, issuer] = key.split(":");
    if (!code || !issuer || !StrKey.isValidEd25519PublicKey(issuer)) return undefined;
    return new Asset(code, issuer).contractId(passphrase);
  } catch {
    return undefined;
  }
}

export interface BooksTarget {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly kind: "smart" | "classic";
}
