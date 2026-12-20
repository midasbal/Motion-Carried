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
import { describeRecipient } from "../accounts/payout.js";
import { fromUtf8 } from "../bytes.js";
import { readContract } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { ArchivedEntryError } from "../rent/archived.js";
import { address as addressVal } from "../scval.js";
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

// biome-ignore lint/suspicious/noExplicitAny: the SDK's generated entry classes are read by field name
type Loose = any;

function accountFact(entry: Loose): AccountFact {
  const a = entry.account ?? entry;
  let buying = 0n;
  let selling = 0n;
  let sponsoring = 0;
  let sponsored = 0;
  const v1 = a.ext?.type === "v1" ? a.ext.value : undefined;
  if (v1) {
    buying = BigInt(v1.liabilities.buying);
    selling = BigInt(v1.liabilities.selling);
    const v2 = v1.ext?.type === "v2" ? v1.ext.value : undefined;
    if (v2) {
      sponsored = Number(v2.numSponsored);
      sponsoring = Number(v2.numSponsoring);
    }
  }
  return {
    balance: BigInt(a.balance),
    sellingLiabilities: selling,
    buyingLiabilities: buying,
    numSubEntries: Number(a.numSubEntries),
    numSponsoring: sponsoring,
    numSponsored: sponsored,
    flags: Number(a.flags),
  };
}

function trustFact(entry: Loose): TrustFact {
  const t = entry.trustLine ?? entry;
  const v1 = t.ext?.type === "v1" ? t.ext.value : undefined;
  return {
    balance: BigInt(t.balance),
    limit: BigInt(t.limit),
    buyingLiabilities: v1 ? BigInt(v1.liabilities.buying) : 0n,
    sellingLiabilities: v1 ? BigInt(v1.liabilities.selling) : 0n,
    flags: Number(t.flags),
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

async function readKeys(server: rpc.Server, keys: readonly xdr.LedgerKey[]) {
  const out: { key: string; val: Loose }[] = [];
  let ledger = 0;
  for (let i = 0; i < keys.length; i += KEYS_PER_REQUEST) {
    const res = await server.getLedgerEntries(...keys.slice(i, i + KEYS_PER_REQUEST));
    ledger = Math.max(ledger, res.latestLedger);
    for (const e of res.entries) out.push({ key: e.key.toXDR("base64"), val: e.val });
  }
  return { entries: out, ledger };
}

/** The decimals a token contract reports, or undefined when it does not answer with a sensible number. */
export async function readContractDecimals(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  token: string,
): Promise<number | undefined> {
  try {
    const d = Number(
      scValToNative(await readContract(server, network, source, token, "decimals", [])),
    );
    return Number.isInteger(d) && d >= 0 && d <= 38 ? d : undefined;
  } catch (e) {
    // A token whose entries are archived is not one that does not answer: it needs a restore first.
    if (e instanceof ArchivedEntryError) throw e;
    return undefined;
  }
}

export interface FactsRequest {
  readonly lines: readonly PayeeLine[];
  /** The treasury: its own account (classic) is read too. */
  readonly treasury: string;
  readonly kind: "classic" | "smart";
  readonly network: NetworkConfig;
  /** Any funded account, as the source of read-only simulations. */
  readonly source: string;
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
    const inst = await server.getLedgerEntries(new Contract(c).getFootprint());
    const data = inst.entries[0]?.val;
    const exec =
      data && data.type === "contractData" && data.contractData.val.type === "scvContractInstance"
        ? data.contractData.val.instance.executable
        : undefined;
    if (exec?.type === "contractExecutableStellarAsset") {
      try {
        const name = scValToNative(
          await readContract(server, req.network, req.source, c, "name", []),
        ) as string;
        if (name === "native") tokenAssets.set(c, { kind: "native" });
        else {
          const [code, issuer] = name.split(":");
          if (code && issuer && StrKey.isValidEd25519PublicKey(issuer)) {
            tokenAssets.set(c, { kind: "issued", code, issuer });
          }
        }
      } catch (e) {
        // A token that will not name itself is treated as an opaque token: only the enforcing simulation decides.
        // One whose entries are archived is a different case: it names itself once restored.
        if (e instanceof ArchivedEntryError) throw e;
      }
    }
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

  const { entries, ledger } = await readKeys(server, keys);
  const found = new Map<string, Loose>();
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
    if (kind === "a") accounts.set(a, val ? accountFact(val.account ?? val) : null);
    else if (kind === "t") trust.set(`${a}|${b}`, val ? trustFact(val.trustLine ?? val) : null);
    else if (kind === "c") contracts.set(a, Boolean(val));
    else if (kind === "d" && val) {
      const data = (val.data ?? val) as Loose;
      const raw = data.dataValue as Uint8Array | { value?: Uint8Array } | undefined;
      const bytes = raw instanceof Uint8Array ? raw : raw?.value;
      if (bytes && fromUtf8(bytes) === "1") memoRequired.add(a);
    } else if (kind === "b") {
      let authorized = true;
      if (val) {
        const native = scValToNative((val.contractData ?? val).val) as { authorized?: boolean };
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
