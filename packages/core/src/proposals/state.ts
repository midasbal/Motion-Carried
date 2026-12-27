import { type Horizon, NotFoundError, type rpc } from "@stellar/stellar-sdk";
import { type Headroom, readHeadroom, type UnitFormat } from "../accounts/headroom.js";
import { contractsToCheck, readWasmHashes, type WasmHashes } from "../accounts/pins.js";
import {
  hasLimit,
  type PolicyDirectory,
  type RuleView,
  readAccountRules,
} from "../accounts/rules.js";
import { ContractNotFound, fetchContractWasmHash } from "../chain.js";
import { loadClassicAccount } from "../classic/account.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import type { NetworkConfig } from "../network.js";
import { ArchivedEntryError } from "../rent/archived.js";
import type { ClassicState, SmartState } from "./revalidate.js";

/**
 * The network has no such account or contract: a classic account nobody funded yet (or a mistyped
 * address that is still a valid key), or a contract that was never deployed. Funding or fixing the
 * address is the remedy, never trying again.
 */
export class AccountNotFound extends Error {
  readonly address: string;
  readonly kind: "classic" | "smart";
  constructor(address: string, kind: "classic" | "smart") {
    super(
      kind === "classic"
        ? "This account does not exist on the network yet. Fund it first."
        : "No contract exists at this address on the network.",
    );
    this.name = "AccountNotFound";
    this.address = address;
    this.kind = kind;
  }
}

/**
 * Read a smart treasury's current state: ledger, code hash, rules and the live headroom of every
 * rule that carries a spending limit. `source` is any funded account; it only supplies the source of read calls.
 */
export async function readSmartState(
  server: rpc.Server,
  network: NetworkConfig,
  account: string,
  source: string,
  directory: PolicyDirectory,
  opts: {
    readonly units?: Readonly<Record<string, UnitFormat>>;
    /** With Horizon, classic accounts used as Delegated signers are read too, so their thresholds can be rechecked. */
    readonly horizon?: Horizon.Server;
    /** Contracts a proposal names that the treasury's rules do not (a policy about to be installed): their code is read too. */
    readonly alsoCheck?: readonly string[];
    /** The rules, when the caller has already started reading them (a page whose sections share one read): they are not read again. */
    readonly rules?: Promise<readonly RuleView[]>;
    /**
     * A read that only shows the state (the authority map) leaves out the headroom of a rule it
     * could not read instead of failing as a whole; the map then says so. Left off, a payout stops.
     */
    readonly headroomMayFail?: boolean;
  },
): Promise<SmartState> {
  // A contract with no live instance is either absent or archived. The rules read says which: an
  // archived one answers with the entries to restore, so that answer wins over "not found".
  const wasm = fetchContractWasmHash(server, account).then(
    (hash) => ({ hash }),
    (error: unknown) => ({ error }),
  );
  const rulesRead = (
    opts.rules ?? readAccountRules(server, network, directory, account, source)
  ).catch(async (e: unknown) => {
    const read = await wasm;
    if (
      !(e instanceof ArchivedEntryError) &&
      "error" in read &&
      read.error instanceof ContractNotFound
    ) {
      throw new AccountNotFound(account, "smart");
    }
    throw e;
  });
  const [latest, found, rules] = await Promise.all([server.getLatestLedger(), wasm, rulesRead]);
  if ("error" in found) {
    throw found.error instanceof ContractNotFound
      ? new AccountNotFound(account, "smart")
      : found.error;
  }
  const ledger = latest.sequence;
  const closeTime = Number(latest.closeTime);
  const wasmHash = found.hash;
  // What is read next depends on the rules and on nothing else, so it is read all at once.
  const limited = rules.flatMap((rule) => {
    const policy = hasLimit(rule)
      ? rule.policies.find((p) => p.kind === "spending-limit")
      : undefined;
    return policy ? [{ rule, policy }] : [];
  });
  const readHeadrooms = Promise.all(
    limited.map(({ rule, policy }) => {
      const read = readHeadroom(server, network, {
        policy: policy.address,
        account,
        ruleId: rule.id,
        source,
        ledger,
      });
      return opts.headroomMayFail ? read.catch(() => undefined) : read;
    }),
  );
  const readDelegates = async (): Promise<Record<string, ClassicAccountInfo>> => {
    const out: Record<string, ClassicAccountInfo> = {};
    if (!opts.horizon) return out;
    const horizon = opts.horizon;
    const addresses = new Set<string>();
    for (const rule of rules)
      for (const s of rule.signers)
        if (s.kind === "delegated" && s.address.startsWith("G")) addresses.add(s.address);
    await Promise.all(
      [...addresses].map(async (address) => {
        try {
          out[address] = await loadClassicAccount(horizon, address);
        } catch {
          // An account that cannot be read is simply not rechecked; the enforcing simulation still decides.
        }
      }),
    );
    return out;
  };
  // The code each contract of the treasury runs now, so the decode can compare it with the pins. A
  // node that cannot answer leaves it out: the decode then says the code was not checked.
  const readHashes = readWasmHashes(server, [
    ...contractsToCheck(rules, account),
    ...(opts.alsoCheck ?? []),
  ]).then(
    (h): WasmHashes | undefined => h,
    () => undefined,
  );
  const [headrooms, delegateAccounts, wasmHashes] = await Promise.all([
    readHeadrooms,
    readDelegates(),
    readHashes,
  ]);
  const headroom: Record<number, Headroom> = {};
  for (const [i, h] of headrooms.entries()) {
    if (h !== undefined) headroom[(limited[i] as { rule: { id: number } }).rule.id] = h;
  }
  return {
    ledger,
    ...(Number.isSafeInteger(closeTime) && closeTime > 0 ? { closeTime } : {}),
    wasmHash,
    rules,
    headroom,
    ...(wasmHashes ? { wasmHashes } : {}),
    ...(opts.units ? { units: opts.units } : {}),
    ...(Object.keys(delegateAccounts).length > 0 ? { delegateAccounts } : {}),
  };
}

/** Read a classic treasury's current state. */
export async function readClassicState(
  horizon: Horizon.Server,
  account: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<ClassicState> {
  try {
    return { now: nowSeconds, account: await loadClassicAccount(horizon, account) };
  } catch (e) {
    if (
      e instanceof NotFoundError ||
      (e as { response?: { status?: number } }).response?.status === 404
    ) {
      throw new AccountNotFound(account, "classic");
    }
    throw e;
  }
}
