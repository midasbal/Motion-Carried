import type { AssetKey, Movement } from "./types.js";

/** A Horizon effect record, reduced to the fields the books read. */
export interface HorizonEffect {
  readonly id: string;
  readonly paging_token: string;
  readonly type: string;
  readonly account?: string;
  readonly created_at: string;
  readonly amount?: string;
  readonly asset_type?: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly starting_balance?: string;
  readonly sold_amount?: string;
  readonly sold_asset_type?: string;
  readonly sold_asset_code?: string;
  readonly sold_asset_issuer?: string;
  readonly bought_amount?: string;
  readonly bought_asset_type?: string;
  readonly bought_asset_code?: string;
  readonly bought_asset_issuer?: string;
  readonly liquidity_pool?: { readonly id?: string };
  /** A trade against a liquidity pool names what the account sold and bought as an asset and an amount. */
  readonly sold?: { readonly asset: string; readonly amount: string };
  readonly bought?: { readonly asset: string; readonly amount: string };
  readonly reserves_deposited?: readonly { readonly asset: string; readonly amount: string }[];
  readonly reserves_received?: readonly { readonly asset: string; readonly amount: string }[];
  readonly shares_received?: string;
  readonly shares_redeemed?: string;
  readonly shares_revoked?: string;
  readonly _links?: { readonly operation?: { readonly href?: string } };
}

/** A Horizon transaction record, reduced to what fees need. */
export interface HorizonTransaction {
  readonly hash: string;
  readonly paging_token: string;
  readonly successful: boolean;
  readonly ledger: number;
  readonly created_at: string;
  readonly fee_account: string;
  readonly fee_charged: string | number;
  readonly source_account: string;
  /** Present on a full transaction record; the approvers are recovered from it. */
  readonly envelope_xdr?: string;
  /** Present when this is a fee bump: the transaction it wraps. */
  readonly inner_transaction?: { readonly hash: string };
}

const pad = (n: string, width = 19): string => n.padStart(width, "0");

/** The toid of a Horizon paging token such as `0027143858303291392-0000000001`. */
export const toidOf = (token: string): bigint => BigInt(token.split("-")[0] ?? "0");
export const ledgerOfToid = (toid: bigint): number => Number(toid >> 32n);
/** The transaction part of an operation's toid (the operation index is the low 12 bits). */
export const txToidOf = (toid: bigint): bigint => toid & ~0xfffn;

/** "10.0000000" to 100000000n. */
export function unitsOf(amount: string): bigint {
  const m = /^(-?)(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new Error(`"${amount}" is not an amount`);
  const whole = BigInt(m[2] ?? "0");
  const frac = BigInt((m[3] ?? "").padEnd(7, "0") || "0");
  const v = whole * 10_000_000n + frac;
  return m[1] === "-" ? -v : v;
}

function keyOf(type?: string, code?: string, issuer?: string): AssetKey {
  if (!type || type === "native") return "native";
  return `${code}:${issuer}`;
}

export interface EffectNotes {
  /** Effects of an unknown kind that name the treasury: surfaced, never silently ignored. */
  readonly unknown: string[];
}

/**
 * Effect types that name no balance change of the account, taken from Horizon's list of effects. A
 * type that is on neither this list nor the cases below is reported in the account's notes, so a new
 * kind of effect is never skipped without a word.
 */
const IGNORED = new Set([
  "account_removed",
  "account_home_domain_updated",
  "account_thresholds_updated",
  "account_flags_updated",
  "account_inflation_destination_updated",
  "signer_created",
  "signer_removed",
  "signer_updated",
  "trustline_created",
  "trustline_removed",
  "trustline_updated",
  "trustline_authorized",
  "trustline_authorized_to_maintain_liabilities",
  "trustline_deauthorized",
  "trustline_flags_updated",
  "data_created",
  "data_removed",
  "data_updated",
  "sequence_bumped",
  "offer_created",
  "offer_removed",
  "offer_updated",
  "claimable_balance_created",
  "claimable_balance_claimant_created",
  "claimable_balance_claimed",
  "claimable_balance_clawed_back",
  "claimable_balance_sponsorship_created",
  "claimable_balance_sponsorship_removed",
  "claimable_balance_sponsorship_updated",
  "account_sponsorship_created",
  "account_sponsorship_removed",
  "account_sponsorship_updated",
  "trustline_sponsorship_created",
  "trustline_sponsorship_removed",
  "trustline_sponsorship_updated",
  "data_sponsorship_created",
  "data_sponsorship_removed",
  "data_sponsorship_updated",
  "signer_sponsorship_created",
  "signer_sponsorship_removed",
  "signer_sponsorship_updated",
  "liquidity_pool_created",
  "liquidity_pool_removed",
  "liquidity_pool_claimable_asset_balance_created",
  "contract_credited",
  "contract_debited",
  "extend_footprint_ttl",
  "restore_footprint",
]);

/**
 * The balance changes of `treasury` that Horizon's effects describe. Give every effect of an
 * operation together: a path payment names its source's trades as well as its debit, and counting
 * both would count the same change twice, so a trade effect is skipped when the same operation
 * also debits the account.
 */
export function movementsOfEffects(
  effects: readonly HorizonEffect[],
  treasury: string,
  txHash: string,
  notes?: EffectNotes,
): Movement[] {
  const mine = effects.filter((e) => e.account === treasury);
  // Operations in which the treasury is debited (the payer of a path payment).
  const debitedOps = new Set<string>();
  for (const e of mine) {
    if (e.type === "account_debited") debitedOps.add(toidOf(e.paging_token).toString());
  }
  const out: Movement[] = [];
  for (const e of mine) {
    const toid = toidOf(e.paging_token);
    const base = {
      source: "effects" as const,
      ledger: ledgerOfToid(toid),
      closedAt: Math.floor(Date.parse(e.created_at) / 1000),
      txHash,
    };
    const add = (suffix: string, asset: AssetKey, delta: bigint, kind: Movement["kind"]): void => {
      if (delta !== 0n) out.push({ ...base, id: `${e.paging_token}${suffix}`, asset, delta, kind });
    };
    switch (e.type) {
      case "account_created":
        if (e.starting_balance) add("", "native", unitsOf(e.starting_balance), "account-created");
        break;
      case "account_credited":
        if (e.amount)
          add("", keyOf(e.asset_type, e.asset_code, e.asset_issuer), unitsOf(e.amount), "transfer");
        break;
      case "account_debited":
        if (e.amount)
          add(
            "",
            keyOf(e.asset_type, e.asset_code, e.asset_issuer),
            -unitsOf(e.amount),
            "transfer",
          );
        break;
      case "trade": {
        // The path payment's own debit already counts what the source gave up and what the
        // destination got; the trade effects of the source describe the same hops again.
        const sameOpDebit = debitedOps.has(toid.toString());
        if (sameOpDebit) break;
        if (e.sold_amount)
          add(
            ".sold",
            keyOf(e.sold_asset_type, e.sold_asset_code, e.sold_asset_issuer),
            -unitsOf(e.sold_amount),
            "trade",
          );
        if (e.bought_amount)
          add(
            ".bought",
            keyOf(e.bought_asset_type, e.bought_asset_code, e.bought_asset_issuer),
            unitsOf(e.bought_amount),
            "trade",
          );
        break;
      }
      case "liquidity_pool_trade": {
        // An offer of the account that crossed a pool: the same rule as a trade against another offer.
        if (debitedOps.has(toid.toString())) break;
        if (e.sold) add(".sold", e.sold.asset, -unitsOf(e.sold.amount), "trade");
        if (e.bought) add(".bought", e.bought.asset, unitsOf(e.bought.amount), "trade");
        break;
      }
      case "liquidity_pool_deposited": {
        (e.reserves_deposited ?? []).forEach((r, i) => {
          add(`.r${i}`, r.asset, -unitsOf(r.amount), "pool");
        });
        if (e.shares_received && e.liquidity_pool?.id)
          add(".shares", `pool:${e.liquidity_pool.id}`, unitsOf(e.shares_received), "pool");
        break;
      }
      case "liquidity_pool_withdrew": {
        (e.reserves_received ?? []).forEach((r, i) => {
          add(`.r${i}`, r.asset, unitsOf(r.amount), "pool");
        });
        if (e.shares_redeemed && e.liquidity_pool?.id)
          add(".shares", `pool:${e.liquidity_pool.id}`, -unitsOf(e.shares_redeemed), "pool");
        break;
      }
      case "liquidity_pool_revoked": {
        if (e.shares_revoked && e.liquidity_pool?.id)
          add(".shares", `pool:${e.liquidity_pool.id}`, -unitsOf(e.shares_revoked), "pool");
        break;
      }
      default:
        if (!IGNORED.has(e.type)) notes?.unknown.push(`${e.type} (${e.paging_token})`);
    }
  }
  return out;
}

/** The fee a transaction cost the treasury, when the treasury was its fee payer. */
export function feeMovement(tx: HorizonTransaction, treasury: string): Movement | undefined {
  if (tx.fee_account !== treasury) return undefined;
  const fee = BigInt(tx.fee_charged);
  if (fee === 0n) return undefined;
  const token = pad(tx.paging_token);
  return {
    id: `${token}-fee`,
    source: "effects",
    ledger: tx.ledger,
    closedAt: Math.floor(Date.parse(tx.created_at) / 1000),
    txHash: tx.hash,
    asset: "native",
    delta: -fee,
    kind: "fee",
  };
}
