import {
  codeKey,
  type Dependency,
  dependencyOf,
  type EntryHealth,
  type EntryRole,
  formatAmount,
  instanceKey,
  type NetworkConfig,
  pinnedContract,
  planExtend,
  planRestore,
  readArchivalSettings,
  readEntries,
  readInstances,
  runExtend,
  runRestore,
  STANDING_ORDER_WASM_HASH,
  standingOrderPolicy,
  TESTNET,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import type { Keypair, rpc } from "@stellar/stellar-sdk";
import { describeError } from "./checks.js";

/**
 * Three light reads before the first faucet call, so a run that cannot work says so in one
 * sentence instead of failing in dozens of ways later: can the machine reach the test network, and
 * are the shared contracts of others that the product builds on still there.
 */

export interface Probe {
  /** What is asked, as a noun a sentence can start with: "the faucet". */
  readonly what: string;
  readonly run: () => Promise<unknown>;
}

/** One sentence about the first thing that cannot be reached, or nothing when all answer. */
export async function unreachableProblem(probes: readonly Probe[]): Promise<string | undefined> {
  const results = await Promise.all(
    probes.map((p) =>
      p.run().then(
        () => undefined,
        (e: unknown) => `${p.what} did not answer (${describeError(e)})`,
      ),
    ),
  );
  const first = results.find((r) => r !== undefined);
  return first
    ? `The test network cannot be reached from this machine: ${first}. Check the internet connection; Node does not use HTTP_PROXY or HTTPS_PROXY.`
    : undefined;
}

/** What each probe asks: the faucet, Horizon and the Soroban RPC answer within 15 seconds. */
export function reachabilityProbes(network: NetworkConfig, server: rpc.Server): Probe[] {
  const get =
    (url: string): (() => Promise<unknown>) =>
    () =>
      fetch(url, { signal: AbortSignal.timeout(15_000) });
  return [
    ...(network.friendbotUrl ? [{ what: "the faucet", run: get(network.friendbotUrl) }] : []),
    { what: "Horizon", run: get(network.horizonUrl) },
    { what: "the Soroban RPC", run: () => server.getHealth() },
  ];
}

const SHARED: readonly (readonly [string, string, EntryRole])[] = [
  ["Ed25519 signature verifier", TESTNET_CONTRACTS.ed25519Verifier, "verifier"],
  ["passkey signature verifier", TESTNET_CONTRACTS.webauthnVerifier, "verifier"],
  ["threshold policy", TESTNET_CONTRACTS.thresholdPolicy, "policy"],
  ["weighted threshold policy", TESTNET_CONTRACTS.weightedThresholdPolicy, "policy"],
  ["spending limit policy", TESTNET_CONTRACTS.spendingLimitPolicy, "policy"],
  ["standing order policy", standingOrderPolicy(TESTNET) as string, "policy"],
];

/** How far the run extends a shared entry it had to restore: well past the few days a restore gives. */
export const REVIVED_DAYS = 45;

/** The exact command that restores the contract an archived shared entry belongs to, one per contract. */
function restoreCommands(archived: readonly EntryHealth[]): string[] {
  const contracts = new Set<string>();
  for (const e of archived) {
    const owner = SHARED.find(
      ([label]) => e.label === `${label} (instance)` || e.label === `${label} (code)`,
    );
    if (owner) contracts.add(owner[1]);
  }
  return [...contracts].map((address) => `carried restore ${address} --key NAME`);
}

/** One sentence for the shared entries that are gone or archived, nothing when they are all live. */
export function sharedProblem(entries: readonly EntryHealth[]): string | undefined {
  const gone = entries.filter((e) => e.state === "missing");
  const archived = entries.filter((e) => e.state === "archived");
  if (gone.length > 0)
    return `The test network no longer holds ${gone.map((e) => e.label).join(", ")}: it was probably reset, and the contract addresses pinned in the product need updating.`;
  if (archived.length > 0)
    return `The shared contracts' ${archived.map((e) => e.label).join(", ")} on the test network ${archived.length === 1 ? "is" : "are"} archived; anyone can restore ${archived.length === 1 ? "it" : "them"}, with no signature of the team's: ${restoreCommands(archived).join(" and ")} (NAME is a key of the keystore that holds a little test XLM), then run again.`;
  return undefined;
}

/**
 * The instance and code entry of every shared contract, read once. The code hash comes from the
 * instance, or from the product's own pin when the instance cannot be read because it is archived.
 */
export async function readShared(
  server: rpc.Server,
  network: NetworkConfig,
): Promise<readonly EntryHealth[]> {
  const instances = await readInstances(
    server,
    SHARED.map(([, address]) => address),
  );
  const deps: Dependency[] = [];
  for (const [label, address, role] of SHARED) {
    deps.push({
      label: `${label} (instance)`,
      kind: "contract-instance",
      address,
      keyXdr: instanceKey(address).toXDR("base64"),
      role,
    });
    const code =
      instances.get(address)?.wasmHash ??
      pinnedContract(address)?.wasmHash ??
      (address === standingOrderPolicy(TESTNET) ? STANDING_ORDER_WASM_HASH : undefined);
    if (code)
      deps.push({
        label: `${label} (code)`,
        kind: "contract-code",
        codeHash: code,
        keyXdr: codeKey(code).toXDR("base64"),
        role,
      });
  }
  return (await readEntries(server, network, deps)).entries;
}

/** What one transaction step of a revival did: the fee the network charged, the transactions and where the entries end. */
export interface Revived {
  readonly fee: bigint;
  readonly hashes: readonly string[];
  /** The last ledger the entries are live for after the step, the earliest of them. */
  readonly liveUntil?: number;
}

/** The two things done to an archived entry. The real ones send transactions; a test passes its own. */
export interface Reviver {
  /** Restore these entries. */
  readonly restore: (entries: readonly EntryHealth[]) => Promise<Revived>;
  /** Extend the entries, now live again, to `days`. */
  readonly extend: (entries: readonly EntryHealth[], days: number) => Promise<Revived>;
}

const amount = (stroops: bigint): string => `${formatAmount(stroops)} XLM`;

const txText = (hashes: readonly string[]): string =>
  hashes.length === 0 ? "no transaction" : `transaction ${hashes.join(", ")}`;

/**
 * Bring back the archived shared entries, which anyone may do by paying, so that a run is not
 * stopped by a rent nobody paid. Returns the one line that says what was done (the entries, each
 * fee, each transaction and the ledger the entries are live to) and the total the payer spent, so the
 * run can count it. A restore that fails throws a sentence to stop with; an extension that fails only
 * says so, since the entries are live. Never called for anything but the test network.
 */
export async function reviveShared(
  network: NetworkConfig,
  entries: readonly EntryHealth[],
  reviver: Reviver,
): Promise<{ readonly line: string; readonly spent: bigint }> {
  const archived = entries.filter((e) => e.state === "archived");
  const names = archived.map((e) => e.label).join(", ");
  const stop = sharedProblem(entries) ?? "No shared entry is archived.";
  if (network.name !== "testnet" || archived.length === 0) throw new Error(stop);
  let restored: Revived;
  try {
    restored = await reviver.restore(archived);
  } catch (e) {
    throw new Error(`${stop} This run tried to restore them and could not: ${describeError(e)}`);
  }
  let after: string;
  let spent = restored.fee;
  try {
    const done = await reviver.extend(archived, REVIVED_DAYS);
    spent += done.fee;
    after = `extended to ${REVIVED_DAYS} days${done.liveUntil === undefined ? "" : ` (live until ledger ${done.liveUntil})`} for ${amount(done.fee)}, ${txText(done.hashes)}`;
  } catch (e) {
    after = `live for the network's minimum only, because extending them failed (${describeError(e)})`;
  }
  return {
    line: `Restored ${names}, archived on the test network and needed by the checks below: restore fee ${amount(restored.fee)}, ${txText(restored.hashes)}, ${after}. Paid by the run's root account: ${amount(spent)}.`,
    spent,
  };
}

/** The reviver that uses the product's own restore and extend, paid by `payer`. */
export function chainReviver(server: rpc.Server, network: NetworkConfig, payer: Keypair): Reviver {
  return {
    restore: async (entries) => {
      const plan = await planRestore(server, network, entries);
      const done = await runRestore(server, network, plan, payer);
      if (done.stillArchived.length > 0)
        throw new Error(`${done.stillArchived.length} entries are still not live`);
      return { fee: done.feeCharged, hashes: done.hashes };
    },
    extend: async (entries, days) => {
      const settings = await readArchivalSettings(server);
      const read = await readEntries(server, network, entries.map(dependencyOf));
      const plan = await planExtend(server, network, read.entries, days, settings);
      if (plan.entries.length === 0) return { fee: 0n, hashes: [] };
      const done = await runExtend(server, network, plan, payer);
      if (done.short.length > 0) throw new Error(`${done.short.length} entries are still short`);
      const ends = done.after.flatMap((e) => (e.liveUntil === undefined ? [] : [e.liveUntil]));
      return {
        fee: done.feeCharged,
        hashes: done.hashes,
        ...(ends.length > 0 ? { liveUntil: Math.min(...ends) } : {}),
      };
    },
  };
}
