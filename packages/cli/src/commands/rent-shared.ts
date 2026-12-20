import {
  type ArchivalSettings,
  assertServesNetwork,
  assertSigningAllowed,
  contractOfAsset,
  type Dependency,
  describeLedgerKey,
  type EntryHealth,
  isRentKey,
  listDependencies,
  priceText,
  readArchivalSettings,
  readEntries,
  retryingReads,
  spendableStroops,
  stroopsText,
} from "@motion-carried/core";
import { type Keypair, rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import type { Ctx } from "../context.js";
import { describeKey, keysDirectory, validName } from "../keystore.js";
import { payeesDirectory } from "../payees.js";
import { type KeyOptions, loadSigner } from "../secrets.js";
import { readTreasuries } from "../treasuries.js";

/** Options the three rent commands share. */
export const RENT_OPTIONS = {
  rpc: {
    type: "string",
    value: "URL",
    help: "Soroban RPC to read from (required on mainnet, which has no default; the testnet default is used otherwise)",
  },
  token: {
    type: "list",
    value: "ASSET",
    help: "also check the treasury's balance entry in this token (repeat); a contract address or CODE:ISSUER. The native asset and the tokens its rules cover are always checked",
  },
  "pool-tokens": {
    type: "boolean",
    help: "also check the tokens the pool's books show this treasury has moved (asks the pool: --pool URL, or the hosted testnet pool)",
  },
  "payees-dir": {
    type: "string",
    value: "DIR",
    help: "where local data is kept: the payee books and the treasury list (for treasury names)",
  },
} as const;

export const explorerTx = (network: string, tx: string): string =>
  `https://stellar.expert/explorer/${network === "mainnet" ? "public" : "testnet"}/tx/${tx}`;

/**
 * The Soroban RPC this command reads: --rpc, else the network's own; mainnet has none by default. An
 * RPC given with --rpc is asked which network it serves and refused when that is not the one named.
 */
export async function serverFor(ctx: Ctx, o: Record<string, unknown>): Promise<rpc.Server> {
  if (typeof o.rpc === "string") {
    const server = retryingReads(new rpc.Server(o.rpc));
    await assertServesNetwork(server, ctx.network);
    return server;
  }
  if (ctx.network.rpcUrl === undefined) {
    throw new UsageError(
      `The ${ctx.network.name} has no default Soroban RPC: give one you trust with --rpc URL. Nothing was read.`,
    );
  }
  return ctx.rpc();
}

/** A G address, a C address, or the name of a treasury in this machine's list. */
export function resolveSubject(
  ctx: Ctx,
  text: string | undefined,
  o: Record<string, unknown>,
): { address: string; classic: boolean } {
  if (!text) throw new UsageError("Give the treasury: an address (G... or C...) or a saved name.");
  if (StrKey.isValidEd25519PublicKey(text)) return { address: text, classic: true };
  if (StrKey.isValidContract(text)) return { address: text, classic: false };
  const list = readTreasuries(payeesDirectory(o["payees-dir"] as string | undefined));
  const here = list.filter((t) => t.name === text && t.network === ctx.network.name);
  const hit = here[0];
  if (hit) {
    return { address: hit.address, classic: StrKey.isValidEd25519PublicKey(hit.address) };
  }
  const elsewhere = list.find((t) => t.name === text);
  throw new UsageError(
    elsewhere
      ? `"${text}" is a ${elsewhere.network} treasury; run with --network ${elsewhere.network}.`
      : `"${text}" is not an address and not a saved treasury name (carried treasury list shows them).`,
  );
}

/** The days a person asked for, or the default. */
export function daysOption(o: Record<string, unknown>, fallback: number): number {
  const v = o.days;
  if (v === undefined) return fallback;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError("--days must be a number above zero.");
  return n;
}

/**
 * The token contracts to check a treasury's balance entry in, besides the ones every health read
 * covers: the ones named with --token, and with --pool-tokens the tokens the pool's books show it moved.
 */
export async function tokensToCheck(
  ctx: Ctx,
  o: Record<string, unknown>,
  treasury: string,
): Promise<string[]> {
  const out = new Set<string>();
  const given = Array.isArray(o.token) ? (o.token as string[]) : [];
  for (const asset of given) {
    const contract = StrKey.isValidContract(asset)
      ? asset
      : contractOfAsset(asset, ctx.network.passphrase);
    if (contract === undefined) {
      throw new UsageError(`"${asset}" is not a token: give a contract address or CODE:ISSUER.`);
    }
    out.add(contract);
  }
  if (o["pool-tokens"] === true) {
    for (const m of await ctx.client(false).movements(treasury)) {
      const contract = contractOfAsset(m.asset, ctx.network.passphrase);
      if (contract !== undefined && StrKey.isValidContract(contract)) out.add(contract);
    }
  }
  return [...out];
}

/** The entries of a contract or treasury and where each stands, with the network's settings. */
export async function readSubject(
  server: rpc.Server,
  ctx: Ctx,
  address: string,
  tokens: readonly string[] = [],
): Promise<{
  entries: readonly EntryHealth[];
  ledger: number;
  settings: ArchivalSettings;
  smart: boolean;
  notes: readonly string[];
}> {
  const list = await listDependencies(server, ctx.network, address, { tokens });
  const reading = await readEntries(server, ctx.network, list.dependencies);
  return {
    entries: reading.entries,
    ledger: reading.ledger,
    settings: await readArchivalSettings(server),
    smart: list.smart,
    notes: list.notes,
  };
}

/** Ledger keys given as XDR text, as entries to look at. Only entries that have rent are accepted. */
export function entriesOfKeys(texts: readonly string[]): Dependency[] {
  const seen = new Set<string>();
  const entries: Dependency[] = [];
  for (const text of texts) {
    let key: xdr.LedgerKey;
    try {
      key = xdr.LedgerKey.fromXDR(text, "base64");
    } catch {
      throw new UsageError(`"${text.slice(0, 30)}..." is not a ledger key (XDR, base64).`);
    }
    if (!isRentKey(key)) {
      throw new UsageError(
        "Only contract data and contract code entries have rent: that key is neither.",
      );
    }
    const entry = { ...describeLedgerKey(key), role: "storage" } as const;
    if (seen.has(entry.keyXdr)) continue;
    seen.add(entry.keyXdr);
    entries.push(entry);
  }
  return entries;
}

/** What pays and how it is known before the plan is confirmed. */
export interface Payer {
  readonly address: string;
  /** Set when the key came from standard input and is already open. */
  readonly keypair?: Keypair;
}

/**
 * The paying account, named for the plan. A keystore key is only described here (its passphrase is
 * asked after the plan is confirmed); a one-time key from stdin has to be read now.
 */
export async function payerOf(ctx: Ctx, o: KeyOptions): Promise<Payer> {
  assertSigningAllowed(ctx.network);
  if (o["key-stdin"]) {
    const signer = await loadSigner(o, ctx.network, ctx.io);
    return { address: signer.keypair.publicKey(), keypair: signer.keypair };
  }
  if (!o.key) {
    throw new UsageError(
      "This command sends a transaction, so it needs the account that pays: --key NAME (carried key list; carried key new NAME makes one), or --key-stdin for a one-time testnet key.",
    );
  }
  const name = validName(o.key);
  try {
    return { address: describeKey(keysDirectory(o["keys-dir"]), name).publicKey };
  } catch {
    throw new UsageError(`There is no key named "${name}" in the keystore (--key).`);
  }
}

/** Open the paying key once the plan is confirmed. */
export async function openPayer(ctx: Ctx, o: KeyOptions, payer: Payer): Promise<Keypair> {
  return payer.keypair ?? (await loadSigner(o, ctx.network, ctx.io)).keypair;
}

/**
 * Refuse before anything is sent when the payer cannot cover the plan. The network checks the
 * payer's balance against what each transaction bids, which is more than the price (the resource
 * fee's margin and the inclusion bid), so that is what has to be on hand; the unused part is refunded.
 */
export async function requireFunds(
  ctx: Ctx,
  payer: string,
  price: bigint,
  mostCharged: bigint,
): Promise<void> {
  let account: Awaited<ReturnType<ReturnType<Ctx["horizon"]>["loadAccount"]>>;
  try {
    account = await ctx.horizon().loadAccount(payer);
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404) {
      throw new UsageError(
        `The paying account ${payer} does not exist on the ${ctx.network.name}. Fund it first (on testnet the faucet does it). Nothing was sent.`,
      );
    }
    throw e;
  }
  const spendable = spendableStroops(account as unknown as Parameters<typeof spendableStroops>[0]);
  if (spendable < mostCharged) {
    throw new UsageError(
      `The paying account can spend ${stroopsText(spendable < 0n ? 0n : spendable)} (its balance after the reserve). The plan costs ${priceText(price)}, and the network needs up to ${priceText(mostCharged)} on hand to take it (the fee bid; what is not used is refunded). Fund the account and run the same command again. Nothing was sent.`,
    );
  }
}

/** What the plan needs on hand, said once in a plan screen. */
export const needsOnHand = (mostCharged: bigint): string =>
  `On hand: the payer needs up to ${priceText(mostCharged)} to submit it (the fee bid; the unused part is refunded).`;

/** The ceiling for unattended runs: --max-price in stroops. */
export const MAX_PRICE_OPTION = {
  "max-price": {
    type: "string",
    value: "STROOPS",
    help: "refuse a plan that costs more than this many stroops (a ceiling for unattended runs with --expect)",
  },
} as const;

/** Refuse a plan above --max-price, before anything is asked or sent. */
export function assertWithinMaxPrice(o: Record<string, unknown>, total: bigint): void {
  const text = o["max-price"];
  if (text === undefined) return;
  if (typeof text !== "string" || !/^\d+$/.test(text)) {
    throw new UsageError("--max-price is a whole number of stroops.");
  }
  if (total > BigInt(text)) {
    throw new UsageError(
      `The plan costs ${priceText(total)}, more than --max-price ${text} stroops. Nothing was sent.`,
    );
  }
}

/** One entry as a line of a plan. */
export function planEntryLine(e: EntryHealth): string {
  const left = e.daysLeft === undefined ? "archived" : `${e.daysLeft.toFixed(1)} days left`;
  return `  ${e.label.padEnd(52)} ${left.padEnd(18)} ${e.address ?? e.codeHash ?? ""}`;
}
