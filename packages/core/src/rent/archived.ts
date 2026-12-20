import { Address, Asset, Networks, scValToNative, type xdr } from "@stellar/stellar-sdk";
import {
  BATCH_WASM_HASHES,
  lookupWasm,
  PINNED_TESTNET_CONTRACTS,
  pinnedContract,
} from "../accounts/registry.js";
import { toHex } from "../bytes.js";
import { ExecutionRefused } from "../refused.js";
import type { EntryRef } from "./types.js";

/**
 * Name a ledger key in plain words and say what it is. A contract this product pins is called by
 * its pinned name ("threshold policy"), its code by the same name plus "code". Everything else is
 * named by its address or code hash, which is all the chain gives.
 */
export function describeLedgerKey(
  key: xdr.LedgerKey,
  labels: (address: string) => string | undefined = () => undefined,
): EntryRef {
  const keyXdr = key.toXDR("base64");
  if (key.type === "contractCode") {
    const codeHash = toHex(key.contractCode.hash.value);
    const pinned = PINNED_TESTNET_CONTRACTS.find((c) => c.wasmHash === codeHash);
    const account = lookupWasm(codeHash);
    const label = pinned
      ? `${pinned.name} code`
      : BATCH_WASM_HASHES.includes(codeHash)
        ? "batch payout contract code"
        : account
          ? "treasury account code"
          : "contract code";
    return { label, kind: "contract-code", codeHash, keyXdr };
  }
  if (key.type === "contractData") {
    const address = Address.fromScAddress(key.contractData.contract).toString();
    const name = labelOfContract(address, labels);
    if (key.contractData.key.type === "scvLedgerKeyContractInstance") {
      return { label: name, kind: "contract-instance", address, keyXdr };
    }
    const hint = storageHint(key.contractData.key);
    return {
      label: `${name} storage${hint ? ` ${hint}` : ""}`,
      kind: "contract-data",
      address,
      keyXdr,
    };
  }
  return { label: `a ${key.type} entry`, kind: "contract-data", keyXdr };
}

/** What a storage key is, in a few characters: its name and arguments, for example `ContextRule(1)`. Empty when it cannot be read. */
export function storageHint(key: xdr.ScVal): string {
  const show = (v: unknown): string => {
    if (typeof v === "bigint" || typeof v === "number") return String(v);
    if (typeof v === "string") return v.length > 14 ? `${v.slice(0, 6)}...${v.slice(-4)}` : v;
    if (v instanceof Uint8Array)
      return `0x${[...v.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    if (Array.isArray(v)) return `[${v.map(show).join(", ")}]`;
    return "?";
  };
  try {
    const native = scValToNative(key) as unknown;
    if (Array.isArray(native) && typeof native[0] === "string") {
      const rest = native.slice(1);
      return rest.length === 0 ? native[0] : `${native[0]}(${rest.map(show).join(", ")})`;
    }
    return show(native);
  } catch {
    return "";
  }
}

/** The native asset's contract on each network the product reads. */
const NATIVE_ASSET_CONTRACTS: ReadonlySet<string> = new Set([
  Asset.native().contractId(Networks.TESTNET),
  Asset.native().contractId(Networks.PUBLIC),
]);

export const NATIVE_ASSET_LABEL = "native asset contract (XLM)";

/** A contract's name: the caller's own label, else its pinned name, else the native asset, else "contract". */
export function labelOfContract(
  address: string,
  labels: (address: string) => string | undefined = () => undefined,
): string {
  return (
    labels(address) ??
    pinnedContract(address)?.name ??
    (NATIVE_ASSET_CONTRACTS.has(address) ? NATIVE_ASSET_LABEL : "contract")
  );
}

/** One entry in a sentence: the name and the address or hash a person can look up. */
export function entryWords(e: EntryRef): string {
  if (e.kind === "contract-code") {
    const hash = e.codeHash ?? "";
    return e.label === "contract code" ? `contract code ${hash}` : `the ${e.label} (${hash})`;
  }
  if (e.kind === "contract-data") return `${e.label} of contract ${e.address ?? "unknown"}`;
  return `the ${e.label} (${e.address ?? "unknown"})`;
}

const xlm = (stroops: bigint): string => {
  const digits = stroops.toString().padStart(8, "0");
  return `${digits.slice(0, -7)}.${digits.slice(-7).replace(/0+$/, "") || "0"}`;
};

/**
 * An entry a call needs has been archived (its rent ran out). The network will not run the call
 * until the entry is restored. This names each entry, what restoring costs (the simulation's
 * price) and the exact command that does it. It is an `ExecutionRefused`, so a run of chunks stops
 * on it like on any other refusal. Browser safe.
 */
export class ArchivedEntryError extends ExecutionRefused {
  /** Every archived entry the simulation named, in plain words and with its ledger key. */
  readonly entries: readonly EntryRef[];
  /** Resource fee of the restore, in stroops, as simulated. */
  readonly restoreFee: string;
  /** The command that restores them, for example `carried restore C... --key NAME`. */
  readonly restoreCommand: string;
  constructor(
    entries: readonly EntryRef[],
    restoreFee: string,
    options: { readonly what?: string; readonly target?: string } = {},
  ) {
    const words =
      entries.length === 0
        ? "an entry the simulation did not name"
        : entries.map(entryWords).join(", ");
    const command = options.target
      ? `carried restore ${options.target} --key NAME`
      : entries.length > 0
        ? `carried restore ${entries.map((e) => `--ledger-key ${e.keyXdr}`).join(" ")} --key NAME`
        : "carried restore TREASURY --key NAME";
    const fee = /^\d+$/.test(restoreFee) ? BigInt(restoreFee) : undefined;
    super(
      `${options.what ?? "This call"} needs entries that have been archived and must be restored first: ${words}. Restore ${entries.length === 1 ? "it" : "them"} with: ${command}. Restoring costs about ${restoreFee} stroops${fee === undefined ? "" : ` (${xlm(fee)} XLM)`}.`,
      `restore needed: ${entries.map((e) => e.keyXdr).join(", ") || "unnamed"}`,
    );
    this.name = "ArchivedEntryError";
    this.entries = entries;
    this.restoreFee = restoreFee;
    this.restoreCommand = command;
  }
}

/** What a simulation says when an entry it needs is archived. */
interface PreambleLike {
  readonly restorePreamble?: {
    readonly minResourceFee?: string;
    readonly transactionData?: { build(): xdr.SorobanTransactionData };
  };
}

/** The keys of the entries a simulation's restore preamble asks to restore. Empty when it names none. */
export function archivedKeysOf(sim: unknown): xdr.LedgerKey[] {
  const data = (sim as PreambleLike).restorePreamble?.transactionData;
  if (!data) return [];
  const footprint = data.build().resources.footprint;
  return [...footprint.readOnly, ...footprint.readWrite];
}

/**
 * The typed error when a simulation says an entry it needs has been archived, else undefined. A
 * read that needs a restore must not look like an empty or failed answer: the entry exists and a
 * paid restore brings it back. `target` is the contract or treasury the restore command names.
 */
export function archivedReadError(
  sim: unknown,
  what: string,
  target?: string,
): ArchivedEntryError | undefined {
  const fee = (sim as PreambleLike).restorePreamble?.minResourceFee;
  if (fee === undefined) return undefined;
  return new ArchivedEntryError(
    archivedKeysOf(sim).map((k) => describeLedgerKey(k)),
    fee,
    { what, ...(target ? { target } : {}) },
  );
}
