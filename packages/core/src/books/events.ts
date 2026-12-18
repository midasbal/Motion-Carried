import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { fromBase64 } from "../bytes.js";
import { type AssetKey, type Movement, type MovementKind, sacContractOf } from "./types.js";

/** An event as `getEvents` returns it (JSON), with topics and value in base64 XDR. */
export interface RpcEvent {
  readonly type?: string;
  readonly ledger: number;
  readonly ledgerClosedAt: string;
  readonly contractId: string;
  readonly id: string;
  readonly txHash: string;
  readonly topic: readonly string[];
  readonly value: string;
  /** Present on some RPC versions: false for an event of a call that was rolled back. */
  readonly inSuccessfulContractCall?: boolean;
}

const decode = (b64: string): unknown => scValToNative(xdr.ScVal.fromXDR(fromBase64(b64)));

const asText = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * An address an event can name: an account (G), a contract (C), a claimable balance (B), a
 * liquidity pool (L) or a muxed account (M). Only the first letter and the length are checked: the
 * event came from the network and the books compare these strings to the treasury, nothing more.
 */
const isAddress = (v: unknown): v is string =>
  typeof v === "string" && /^[GCBLM][A-Z2-7]{55,}$/.test(v);

function amountOf(value: unknown): { amount: bigint; muxedId?: string } | undefined {
  if (typeof value === "bigint") return { amount: value };
  if (typeof value === "number" && Number.isInteger(value)) return { amount: BigInt(value) };
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.amount === "bigint") {
      const mux = o.to_muxed_id;
      return {
        amount: o.amount,
        ...(mux === undefined || mux === null ? {} : { muxedId: String(mux) }),
      };
    }
  }
  return undefined;
}

/** Whether an asset topic names an asset the Stellar Asset Contract of this network would carry. */
function assetOfTopic(
  topic: unknown,
  contract: string,
  passphrase: string,
): { key: AssetKey; sac: boolean } | undefined {
  const text = asText(topic);
  if (text === undefined) return undefined;
  const key: AssetKey = text === "native" ? "native" : text;
  // A claimed asset is only believed when the emitting contract is that asset's own contract.
  return sacContractOf(key, passphrase) === contract ? { key, sac: true } : undefined;
}

const toSeconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/**
 * The balance changes of `treasury` that one event describes, or none. Understands the Stellar
 * Asset Contract events (transfer with the asset as a fourth topic, mint, burn, clawback, fee) and
 * the plain token events (transfer, mint, burn with no asset topic). An event is attributed to a
 * classic asset only when its contract is that asset's own contract; any other contract's events
 * are kept under that contract and never merged into XLM or an issued asset.
 */
export function movementsOfEvent(ev: RpcEvent, treasury: string, passphrase: string): Movement[] {
  if (ev.inSuccessfulContractCall === false) return [];
  let topics: unknown[];
  let value: unknown;
  try {
    topics = ev.topic.map(decode);
    value = decode(ev.value);
  } catch {
    return [];
  }
  const name = asText(topics[0]);
  const amt = amountOf(value);
  if (!name || !amt) return [];
  const base = {
    source: "events" as const,
    ledger: ev.ledger,
    closedAt: toSeconds(ev.ledgerClosedAt),
    txHash: ev.txHash,
  };
  const fromAsset = (idx: number): { key: AssetKey; token?: string } => {
    const a = assetOfTopic(topics[idx], ev.contractId, passphrase);
    return a ? { key: a.key } : { key: `contract:${ev.contractId}`, token: ev.contractId };
  };
  const make = (
    suffix: string,
    asset: { key: AssetKey; token?: string },
    delta: bigint,
    kind: MovementKind,
    counterparty?: string,
  ): Movement => ({
    ...base,
    id: `${ev.id}${suffix}`,
    asset: asset.key,
    delta,
    kind,
    ...(counterparty ? { counterparty } : {}),
    ...(amt.muxedId && delta > 0n ? { muxedId: amt.muxedId } : {}),
    ...(asset.token ? { token: asset.token } : { token: ev.contractId }),
  });
  const out: Movement[] = [];
  const a1 = topics[1];
  const a2 = topics[2];
  switch (name) {
    case "transfer": {
      if (!isAddress(a1) || !isAddress(a2)) return [];
      const asset = fromAsset(3);
      if (a1 === treasury && a2 === treasury) return [];
      if (a1 === treasury) out.push(make("", asset, -amt.amount, "transfer", a2));
      else if (a2 === treasury) out.push(make("", asset, amt.amount, "transfer", a1));
      return out;
    }
    case "mint": {
      // Stellar Asset Contract: [mint, to, asset]. Plain token: [mint, to] or [mint, admin, to].
      const to = topics.length >= 3 && isAddress(a2) && !asText(a2)?.includes(":") ? a2 : a1;
      if (!isAddress(to) || to !== treasury) return [];
      const asset = fromAsset(2);
      return [make("", asset, amt.amount, "mint")];
    }
    case "burn": {
      if (!isAddress(a1) || a1 !== treasury) return [];
      return [make("", fromAsset(2), -amt.amount, "burn")];
    }
    case "clawback": {
      const from = topics.length >= 3 && isAddress(a2) ? a2 : a1;
      if (!isAddress(from) || from !== treasury) return [];
      return [make("", fromAsset(2), -amt.amount, "clawback")];
    }
    case "fee": {
      // [fee, payer] from the native contract; a negative amount is a refund.
      if (!isAddress(a1) || a1 !== treasury) return [];
      const native = sacContractOf("native", passphrase);
      if (native !== ev.contractId) return [];
      return [make("", { key: "native" }, -amt.amount, "fee")];
    }
    default:
      return [];
  }
}
