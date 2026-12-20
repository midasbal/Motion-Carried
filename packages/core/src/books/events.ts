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

/** The asset an event's asset topic names, believed only when the emitting contract is that asset's own contract. */
function assetOfTopic(topic: unknown, contract: string, passphrase: string): AssetKey | undefined {
  const text = asText(topic);
  if (text === undefined) return undefined;
  return sacContractOf(text, passphrase) === contract ? text : undefined;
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
  // Addresses come first and the asset, when the event names one, comes last. Reading the asset from
  // the end keeps the old Stellar Asset Contract shape (an admin address before the recipient) right too.
  const rest = topics.slice(1);
  const tail = rest[rest.length - 1];
  const assetTopic = rest.length > 0 && !isAddress(tail) ? rest.pop() : undefined;
  const asset = ((): { key: AssetKey; token?: string } => {
    const named = assetOfTopic(assetTopic, ev.contractId, passphrase);
    return named ? { key: named } : { key: `contract:${ev.contractId}`, token: ev.contractId };
  })();
  const make = (
    delta: bigint,
    kind: MovementKind,
    counterparty?: string,
    key: { key: AssetKey; token?: string } = asset,
  ): Movement => ({
    ...base,
    id: ev.id,
    asset: key.key,
    delta,
    kind,
    ...(counterparty ? { counterparty } : {}),
    ...(amt.muxedId && delta > 0n ? { muxedId: amt.muxedId } : {}),
    ...(key.token ? { token: key.token } : { token: ev.contractId }),
  });
  const first = rest[0];
  const last = rest[rest.length - 1];
  switch (name) {
    case "transfer": {
      const [from, to] = rest;
      if (!isAddress(from) || !isAddress(to) || from === to) return [];
      if (from === treasury) return [make(-amt.amount, "transfer", to)];
      if (to === treasury) return [make(amt.amount, "transfer", from)];
      return [];
    }
    case "mint": {
      // [mint, to] or [mint, admin, to], and a Stellar Asset Contract adds the asset after them.
      if (!isAddress(last) || last !== treasury) return [];
      return [make(amt.amount, "mint")];
    }
    case "burn": {
      if (!isAddress(first) || first !== treasury) return [];
      return [make(-amt.amount, "burn")];
    }
    case "clawback": {
      // [clawback, admin, from, asset] or [clawback, from, asset]: the account clawed back from is the last address.
      if (!isAddress(last) || last !== treasury) return [];
      return [make(-amt.amount, "clawback")];
    }
    case "fee": {
      // [fee, payer] from the native contract; a negative amount is a refund.
      if (!isAddress(first) || first !== treasury) return [];
      const native = sacContractOf("native", passphrase);
      if (native !== ev.contractId) return [];
      return [make(-amt.amount, "fee", undefined, { key: "native" })];
    }
    default:
      return [];
  }
}
