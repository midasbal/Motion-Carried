import {
  Address,
  Asset,
  Contract,
  type rpc,
  StrKey,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";
import type { TransferFact } from "./reconcile.js";

/**
 * The second layer of the simulation check. The first compares what a token ANNOUNCED (its transfer
 * events) with the decode. A token that announces one thing and does another passes that check. This
 * layer compares what the simulation CHANGED: the balance entries of the treasury and of every
 * payee, before and after, with what the decode says should have moved.
 *
 * It can only be done for tokens whose balance storage is known. A Stellar Asset Contract keeps a
 * classic holder's balance in the account or trustline entry and a contract holder's in a Balance
 * entry of its own; any other token keeps its balances however its author chose, so for those only
 * the events are checked, and the result says so.
 */

export interface BalanceChange {
  readonly holder: string;
  /** The token contract whose balance changed. */
  readonly token: string;
  readonly before: bigint;
  readonly after: bigint;
}

/** One state change of a simulation, as the SDK returns it. */
export interface StateChangeLike {
  readonly type: string;
  readonly before?: xdr.LedgerEntry | null;
  readonly after?: xdr.LedgerEntry | null;
  readonly key: xdr.LedgerKey;
}

const sym = (v: xdr.ScVal): string | undefined => {
  try {
    const n = scValToNative(v);
    return typeof n === "string" ? n : undefined;
  } catch {
    return undefined;
  }
};

interface Reading {
  readonly holder: string;
  readonly token: string;
  readonly amount: bigint;
}

/** The balance an entry records, and whose it is and in which token, when it is a balance entry this knows. */
/** An Ed25519 key as the SDK holds it: the bytes themselves or a wrapper around them. */
const keyBytes = (k: { ed25519: unknown }): Uint8Array => {
  const v = k.ed25519 as Uint8Array | { value: Uint8Array };
  return v instanceof Uint8Array ? v : v.value;
};

function readEntry(entry: xdr.LedgerEntry, passphrase: string): Reading | undefined {
  const data = entry.data as unknown as {
    type: string;
    account?: { accountId: { ed25519: unknown }; balance: bigint | number | string };
    trustLine?: {
      accountId: { ed25519: unknown };
      asset: { type: string };
      balance: bigint | number | string;
    };
    contractData?: { contract: xdr.ScAddress; key: xdr.ScVal; val: xdr.ScVal };
  };
  if (data.type === "account" && data.account) {
    return {
      holder: StrKey.encodeEd25519PublicKey(keyBytes(data.account.accountId)),
      token: Asset.native().contractId(passphrase),
      amount: BigInt(data.account.balance),
    };
  }
  if (data.type === "trustline" && data.trustLine) {
    const t = data.trustLine;
    const kind = t.asset.type;
    if (kind !== "assetTypeCreditAlphanum4" && kind !== "assetTypeCreditAlphanum12")
      return undefined;
    try {
      const body = ((t.asset as unknown as { alphaNum4?: unknown }).alphaNum4 ??
        (t.asset as unknown as { alphaNum12?: unknown }).alphaNum12) as {
        assetCode: Uint8Array | { value: Uint8Array };
        issuer: { ed25519: unknown };
      };
      const raw = body.assetCode instanceof Uint8Array ? body.assetCode : body.assetCode.value;
      const code = new TextDecoder().decode(raw).replace(/\0+$/, "");
      const asset = new Asset(code, StrKey.encodeEd25519PublicKey(keyBytes(body.issuer)));
      return {
        holder: StrKey.encodeEd25519PublicKey(keyBytes(t.accountId)),
        token: asset.contractId(passphrase),
        amount: BigInt(t.balance),
      };
    } catch {
      return undefined;
    }
  }
  if (data.type === "contractData" && data.contractData) {
    const { contract, key, val } = data.contractData;
    const k = key as unknown as { type: string; vec?: xdr.ScVal[] | null };
    if (k.type !== "scvVec" || !k.vec || k.vec.length !== 2) return undefined;
    if (sym(k.vec[0] as xdr.ScVal) !== "Balance") return undefined;
    let holder: string;
    let token: string;
    let amount: unknown;
    try {
      holder = Address.fromScVal(k.vec[1] as xdr.ScVal).toString();
      token = Address.fromScAddress(contract).toString();
      const v = scValToNative(val) as unknown;
      amount = typeof v === "bigint" ? v : (v as { amount?: unknown } | null)?.amount;
    } catch {
      return undefined;
    }
    if (typeof amount !== "bigint") return undefined;
    return { holder, token, amount };
  }
  return undefined;
}

/** Every balance a simulation changed, for the balance entries this understands. An entry that did not exist counts as zero. */
export function balanceChangesOf(
  changes: readonly StateChangeLike[],
  passphrase: string,
): BalanceChange[] {
  const out: BalanceChange[] = [];
  for (const c of changes) {
    const before = c.before ? readEntry(c.before, passphrase) : undefined;
    const after = c.after ? readEntry(c.after, passphrase) : undefined;
    const one = after ?? before;
    if (!one) continue;
    out.push({
      holder: one.holder,
      token: one.token,
      before: before?.amount ?? 0n,
      after: after?.amount ?? 0n,
    });
  }
  return out;
}

export interface BalanceReconciliation {
  readonly ok: boolean;
  /** Tokens whose balance changes were compared with the decode. */
  readonly checked: readonly string[];
  /** Tokens named by the decode that are not Stellar Asset Contracts: only their events were checked. */
  readonly eventsOnly: readonly string[];
  readonly mismatches: readonly string[];
}

const short = (a: string): string => `${a.slice(0, 6)}...${a.slice(-6)}`;

/**
 * Compare, for every Stellar Asset Contract the decode names, the balance change of the treasury and
 * of each payee in the simulation with what the decode implies. A token that is not one is listed as
 * checked by events only. `isStellarAsset` says which is which.
 */
export function reconcileBalances(
  expected: readonly TransferFact[],
  changes: readonly BalanceChange[],
  account: string,
  isStellarAsset: ReadonlySet<string>,
): BalanceReconciliation {
  const tokens = [...new Set(expected.map((t) => t.token))];
  const checked: string[] = [];
  const eventsOnly: string[] = [];
  const mismatches: string[] = [];
  for (const token of tokens) {
    if (!isStellarAsset.has(token)) {
      eventsOnly.push(token);
      continue;
    }
    checked.push(token);
    const want = new Map<string, bigint>([[account, 0n]]);
    for (const t of expected.filter((x) => x.token === token)) {
      want.set(t.from, (want.get(t.from) ?? 0n) - t.amount);
      want.set(t.to, (want.get(t.to) ?? 0n) + t.amount);
    }
    for (const [holder, delta] of want) {
      const seen = changes
        .filter((c) => c.token === token && c.holder === holder)
        .reduce((n, c) => n + (c.after - c.before), 0n);
      if (seen !== delta) {
        mismatches.push(
          `Token ${short(token)}: the simulation changes the balance of ${short(holder)} by ${seen} base units, but the decode implies ${delta}.`,
        );
      }
    }
  }
  return { ok: mismatches.length === 0, checked, eventsOnly, mismatches };
}

/** Whether a contract is a Stellar Asset Contract, read from its instance on the ledger. A read that fails says no. */
export async function readStellarAssetContracts(
  server: rpc.Server,
  tokens: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const token of tokens) {
    try {
      const res = await server.getLedgerEntries(new Contract(token).getFootprint());
      const data = res.entries[0]?.val as unknown as
        | {
            type: string;
            contractData?: { val: { type: string; instance?: { executable: { type: string } } } };
          }
        | undefined;
      const exec = data?.contractData?.val.instance?.executable.type;
      if (data?.type === "contractData" && exec === "contractExecutableStellarAsset")
        out.add(token);
    } catch {
      // Unknown means events only, which is the safe direction: nothing is claimed that was not checked.
    }
  }
  return out;
}

/** The simulation's state changes, when the RPC returned them. */
const stateChangesOf = (sim: unknown): readonly StateChangeLike[] | undefined =>
  (sim as { stateChanges?: readonly StateChangeLike[] }).stateChanges;

/**
 * The balance layer for one simulation: which tokens the decode names, which of them are Stellar
 * Asset Contracts, and whether the balances the simulation changed agree with the decode. When the
 * RPC returned no state changes at all nothing can be compared and every token is listed as checked
 * by events only, with `unavailable` set so the reader is told why.
 */
export async function checkSimulatedBalances(
  server: rpc.Server,
  passphrase: string,
  sim: unknown,
  expected: readonly TransferFact[],
  account: string,
): Promise<BalanceReconciliation & { readonly unavailable: boolean }> {
  const tokens = [...new Set(expected.map((t) => t.token))];
  if (tokens.length === 0) {
    return { ok: true, checked: [], eventsOnly: [], mismatches: [], unavailable: false };
  }
  const changes = stateChangesOf(sim);
  if (!changes) {
    return { ok: true, checked: [], eventsOnly: tokens, mismatches: [], unavailable: true };
  }
  const sacs = await readStellarAssetContracts(server, tokens);
  const rec = reconcileBalances(expected, balanceChangesOf(changes, passphrase), account, sacs);
  return { ...rec, unavailable: false };
}
