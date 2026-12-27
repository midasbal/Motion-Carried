import {
  Address,
  Asset,
  Contract,
  Keypair,
  type rpc,
  StrKey,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { NATIVE_UNIT, type UnitFormat } from "../accounts/headroom.js";
import { describeRecipient } from "../accounts/payout.js";
import { fromUtf8 } from "../bytes.js";
import { ContractReadError, readContract } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { ArchivedEntryError } from "../rent/archived.js";
import { address as addressVal } from "../scval.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { assetKey, type PayeeAsset, type PayeeLine } from "./list.js";

/**
 * What the chain says about the accounts, trustlines and contracts a payout touches, read in as few
 * RPC calls as the limit allows (a request may name 200 ledger entries). Reading is all this does:
 * the rules that use it are in preflight.ts and are pure.
 */

export const MEMO_REQUIRED_KEY = "config.memo_required";
/** The ledger's base reserve in stroops. Both public networks use 0.5 XLM; it is a network setting. */
export const BASE_RESERVE = 5_000_000n;
const KEYS_PER_REQUEST = 200;

export interface AccountFact {
  readonly balance: bigint;
  readonly sellingLiabilities: bigint;
  readonly buyingLiabilities: bigint;
  readonly numSubEntries: number;
  readonly numSponsoring: number;
  readonly numSponsored: number;
  /** Account flags: 1 authorization required, 2 revocable, 4 immutable, 8 clawback enabled. */
  readonly flags: number;
}

export interface TrustFact {
  readonly balance: bigint;
  readonly limit: bigint;
  readonly buyingLiabilities: bigint;
  readonly sellingLiabilities: bigint;
  /** Trustline flags: 1 authorized, 2 authorized to maintain liabilities only. */
  readonly flags: number;
}

export interface ChainFacts {
  readonly ledger: number;
  /** By G address; null when no such account exists. */
  readonly accounts: ReadonlyMap<string, AccountFact | null>;
  /** By `G|asset`; null when there is no trustline. */
  readonly trust: ReadonlyMap<string, TrustFact | null>;
  /** G addresses whose data entry config.memo_required is the text "1" (SEP-29). */
  readonly memoRequired: ReadonlySet<string>;
  /** By C address: whether a contract instance exists there. */
  readonly contracts: ReadonlyMap<string, boolean>;
  /** Token contracts that are Stellar Asset Contracts, and the asset each one wraps. */
  readonly tokenAssets: ReadonlyMap<string, PayeeAsset>;
  /** A contract's balance entry in a Stellar Asset Contract, by `C|token`; null when it has none yet. */
  readonly contractBalances: ReadonlyMap<string, { readonly authorized: boolean } | null>;
  /** Balance of the treasury in each smart token, by token contract; read with the token's own `balance`. */
  readonly tokenBalances: ReadonlyMap<string, bigint>;
  /**
   * Decimals of every token contract named in the payout, read from the token itself (`decimals()`);
   * seven for a Stellar Asset Contract. A token that did not answer has no entry.
   */
  readonly decimals: ReadonlyMap<string, number>;
}

export const trustKey = (g: string, a: PayeeAsset): string => `${g}|${assetKey(a)}`;

const accountId = (g: string) => Keypair.fromPublicKey(g).xdrAccountId();

function sdkAsset(a: PayeeAsset): Asset | undefined {
  if (a.kind === "native") return Asset.native();
  if (a.kind === "issued") return new Asset(a.code, a.issuer);
  return undefined;
}

function accountFact(a: xdr.AccountEntry): AccountFact {
  const v1 = a.ext.type === "v1" ? a.ext.v1 : undefined;
  const v2 = v1?.ext.type === "v2" ? v1.ext.v2 : undefined;
  return {
    balance: a.balance,
    sellingLiabilities: v1?.liabilities.selling ?? 0n,
    buyingLiabilities: v1?.liabilities.buying ?? 0n,
    numSubEntries: a.numSubEntries,
    numSponsoring: v2?.numSponsoring ?? 0,
    numSponsored: v2?.numSponsored ?? 0,
    flags: a.flags,
  };
}

function trustFact(t: xdr.TrustLineEntry): TrustFact {
  const v1 = t.ext.type === "v1" ? t.ext.v1 : undefined;
  return {
    balance: t.balance,
    limit: t.limit,
    buyingLiabilities: v1?.liabilities.buying ?? 0n,
    sellingLiabilities: v1?.liabilities.selling ?? 0n,
    flags: t.flags,
  };
}

const balanceKey = (contract: string, holder: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), addressVal(holder)]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

async function readKeys(server: rpc.Server, keys: readonly xdr.LedgerKey[], progress?: () => void) {
  const out: { key: string; val: xdr.LedgerEntryData }[] = [];
  let ledger = 0;
  for (let i = 0; i < keys.length; i += KEYS_PER_REQUEST) {
    const res = await server.getLedgerEntries(...keys.slice(i, i + KEYS_PER_REQUEST));
    ledger = Math.max(ledger, res.latestLedger);
    for (const e of res.entries) out.push({ key: e.key.toXDR("base64"), val: e.val });
    progress?.();
  }
  return { entries: out, ledger };
}

/**
 * The decimals a token contract reports. Only an unsigned integer counts as an answer (a token
 * that answers with text, a flag or a signed number has not said how its amounts are scaled), and
 * only a sensible one (at most 38 places). `undefined` means the token gave no usable answer: it
 * has no `decimals`, or answered with something that is not a count of places. A read that failed
 * (the network or the node, not the token) throws, so a failed read is never taken for a missing
 * answer; an archived token throws too, since it names itself once restored.
 */
export async function readContractDecimals(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  token: string,
): Promise<number | undefined> {
  let value: xdr.ScVal;
  try {
    value = await readContract(server, network, source, token, "decimals", []);
  } catch (e) {
    if (e instanceof ArchivedEntryError) throw e;
    if (e instanceof ContractReadError) return undefined;
    throw e;
  }
  const raw =
    value.type === "scvU32" || value.type === "scvU64" || value.type === "scvU128"
      ? BigInt(scValToNative(value) as number | bigint)
      : undefined;
  return raw !== undefined && raw <= 38n ? Number(raw) : undefined;
}

/**
 * The classic asset a Stellar Asset Contract wraps, or undefined when the contract is another kind
 * of token (or will not name itself: then only the enforcing simulation decides). A contract whose
 * entries are archived is a different case and throws: it names itself once restored.
 */
export async function readStellarAsset(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  contract: string,
): Promise<PayeeAsset | undefined> {
  const inst = await server.getLedgerEntries(new Contract(contract).getFootprint());
  const data = inst.entries[0]?.val;
  const exec =
    data && data.type === "contractData" && data.contractData.val.type === "scvContractInstance"
      ? data.contractData.val.instance.executable
      : undefined;
  if (exec?.type !== "contractExecutableStellarAsset") return undefined;
  try {
    const name = scValToNative(
      await readContract(server, network, source, contract, "name", []),
    ) as string;
    if (name === "native") return { kind: "native" };
    const [code, issuer] = name.split(":");
    if (code && issuer && StrKey.isValidEd25519PublicKey(issuer)) {
      return { kind: "issued", code, issuer };
    }
  } catch (e) {
    if (e instanceof ArchivedEntryError) throw e;
  }
  return undefined;
}

/** Units read from the chain, kept per node: a token's decimals never change. */
const unitMemory = new WeakMap<rpc.Server, Map<string, UnitFormat>>();

export interface TokenUnitsRead {
  /** How to write an amount of each token that was read. */
  readonly units: Readonly<Record<string, UnitFormat>>;
  /** Tokens whose decimals could not be read: their amounts must be shown in base units, and said so. */
  readonly unread: readonly string[];
}

/**
 * The units to show amounts of these tokens in, read from the chain and remembered. A Stellar Asset
 * Contract is the network's own definition of its asset (seven decimals, the asset named in full,
 * issuer included). Any other token is read with its own `decimals()` and carries no symbol: a
 * token's own name for itself proves nothing, so its amounts are labelled with its contract address.
 */
export async function readTokenUnits(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  tokens: readonly string[],
): Promise<TokenUnitsRead> {
  const memory = unitMemory.get(server) ?? new Map<string, UnitFormat>();
  unitMemory.set(server, memory);
  const units: Record<string, UnitFormat> = {};
  const unread: string[] = [];
  // Each token is asked about at once: they do not depend on each other.
  const found = await Promise.all(
    [...new Set(tokens)].map(async (token) => {
      let unit = token === TESTNET_CONTRACTS.nativeAsset ? NATIVE_UNIT : memory.get(token);
      if (!unit) {
        try {
          const asset = await readStellarAsset(server, network, source, token);
          if (asset?.kind === "native") unit = NATIVE_UNIT;
          else if (asset?.kind === "issued") {
            unit = { symbol: `${asset.code}:${asset.issuer}`, decimals: 7 };
          } else {
            const decimals = await readContractDecimals(server, network, source, token);
            if (decimals !== undefined) unit = { decimals };
          }
        } catch {
          unit = undefined;
        }
        if (unit) memory.set(token, unit);
      }
      return { token, unit };
    }),
  );
  for (const { token, unit } of found) {
    if (unit) units[token] = unit;
    else unread.push(token);
  }
  return { units, unread };
}

export interface FactsRequest {
  readonly lines: readonly PayeeLine[];
  /** The treasury: its own account (classic) is read too. */
  readonly treasury: string;
  readonly kind: "classic" | "smart";
  readonly network: NetworkConfig;
  /** Any funded account, as the source of read-only simulations. */
  readonly source: string;
  /** Called after each read, so a caller with a time limit can see a long list is moving. */
  readonly progress?: () => void;
}

/**
 * Read everything the preflight rules need. For a payout of N payees this is a few RPC calls, not N:
 * ledger entries for accounts, trustlines, data entries and contract instances go out in batches.
 */
export async function gatherFacts(server: rpc.Server, req: FactsRequest): Promise<ChainFacts> {
  const gAddresses = new Set<string>();
  const cAddresses = new Set<string>();
  const assets = new Map<string, PayeeAsset>();
  const tokenContracts = new Set<string>();
  for (const l of req.lines) {
    const info = describeRecipient(l.to);
    if (info.kind === "account" || info.kind === "muxed-account") gAddresses.add(info.base);
    else cAddresses.add(info.base);
    assets.set(assetKey(l.asset), l.asset);
    if (l.asset.kind === "contract") tokenContracts.add(l.asset.contract);
  }
  if (req.kind === "classic") gAddresses.add(req.treasury);

  // Token contracts first: a Stellar Asset Contract tells which classic asset it wraps.
  const tokenAssets = new Map<string, PayeeAsset>();
  for (const c of tokenContracts) {
    const asset = await readStellarAsset(server, req.network, req.source, c);
    if (asset) tokenAssets.set(c, asset);
  }
  // The scale an amount is read with: a Stellar Asset Contract has seven decimals; any other token says its own.
  const decimals = new Map<string, number>();
  for (const c of tokenContracts) {
    if (tokenAssets.has(c)) {
      decimals.set(c, 7);
      continue;
    }
    const d = await readContractDecimals(server, req.network, req.source, c);
    // A token that does not answer has no entry: the preflight then refuses amounts in it, because the scale is unknown.
    if (d !== undefined) decimals.set(c, d);
  }
  for (const a of tokenAssets.values()) assets.set(assetKey(a), a);
  // An issuer's flags decide whether a contract holder needs the issuer's authorization.
  for (const a of assets.values()) if (a.kind === "issued") gAddresses.add(a.issuer);

  const keys: xdr.LedgerKey[] = [];
  const tags: string[] = [];
  const add = (tag: string, key: xdr.LedgerKey): void => {
    tags.push(tag);
    keys.push(key);
  };
  for (const g of gAddresses) {
    add(`a|${g}`, xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: accountId(g) })));
    if (g !== req.treasury || req.kind === "smart") {
      add(
        `d|${g}`,
        xdr.LedgerKey.data(
          new xdr.LedgerKeyData({ accountId: accountId(g), dataName: MEMO_REQUIRED_KEY }),
        ),
      );
    }
    for (const a of assets.values()) {
      if (a.kind !== "issued") continue;
      add(
        `t|${g}|${assetKey(a)}`,
        xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: accountId(g),
            asset: (sdkAsset(a) as Asset).toTrustLineXDRObject(),
          }),
        ),
      );
    }
  }
  for (const c of cAddresses) add(`c|${c}`, new Contract(c).getFootprint());
  // A contract holder's balance in a Stellar Asset Contract: it decides whether an issuer that requires authorization has approved it.
  const sacTokens = new Set<string>([...tokenAssets.keys()]);
  for (const a of assets.values()) {
    if (a.kind === "issued")
      sacTokens.add((sdkAsset(a) as Asset).contractId(req.network.passphrase));
  }
  // The smart treasury's own balance entry too: an issuer that froze it makes every transfer fail.
  const holders = new Set<string>(cAddresses);
  if (req.kind === "smart") holders.add(req.treasury);
  for (const c of holders) for (const t of sacTokens) add(`b|${c}|${t}`, balanceKey(t, c));

  const { entries, ledger } = await readKeys(server, keys, req.progress);
  const found = new Map<string, xdr.LedgerEntryData>();
  for (const e of entries) found.set(e.key, e.val);
  const accounts = new Map<string, AccountFact | null>();
  const trust = new Map<string, TrustFact | null>();
  const memoRequired = new Set<string>();
  const contracts = new Map<string, boolean>();
  const contractBalances = new Map<string, { authorized: boolean } | null>();
  keys.forEach((k, i) => {
    const tag = tags[i] as string;
    const val = found.get(k.toXDR("base64"));
    const [kind, a, b] = tag.split("|") as [string, string, string];
    if (kind === "a") accounts.set(a, val?.type === "account" ? accountFact(val.account) : null);
    else if (kind === "t") {
      trust.set(`${a}|${b}`, val?.type === "trustline" ? trustFact(val.trustLine) : null);
    } else if (kind === "c") contracts.set(a, Boolean(val));
    else if (kind === "d" && val?.type === "data") {
      if (fromUtf8(val.data.dataValue.toBytes()) === "1") memoRequired.add(a);
    } else if (kind === "b") {
      let authorized = true;
      if (val?.type === "contractData") {
        const native = scValToNative(val.contractData.val) as { authorized?: boolean };
        authorized = native?.authorized !== false;
      }
      contractBalances.set(`${a}|${b}`, val ? { authorized } : null);
    }
  });
  for (const g of gAddresses) if (!accounts.has(g)) accounts.set(g, null);

  const tokenBalances = new Map<string, bigint>();
  if (req.kind === "smart") {
    for (const c of new Set(
      req.lines.flatMap((l) => (l.asset.kind === "contract" ? [l.asset.contract] : [])),
    )) {
      const v = await readContract(server, req.network, req.source, c, "balance", [
        addressVal(req.treasury),
      ]);
      tokenBalances.set(c, BigInt(scValToNative(v) as bigint | number | string));
    }
    for (const l of req.lines) {
      if (l.asset.kind === "native" || l.asset.kind === "issued") {
        const sac = (sdkAsset(l.asset) as Asset).contractId(req.network.passphrase);
        if (!tokenBalances.has(sac)) {
          const v = await readContract(server, req.network, req.source, sac, "balance", [
            addressVal(req.treasury),
          ]);
          tokenBalances.set(sac, BigInt(scValToNative(v) as bigint | number | string));
        }
      }
    }
  }
  return {
    ledger,
    accounts,
    trust,
    memoRequired,
    contracts,
    tokenAssets,
    contractBalances,
    tokenBalances,
    decimals,
  };
}
