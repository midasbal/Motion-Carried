import {
  codeKey,
  type Dependency,
  type EntryHealth,
  type EntryRole,
  instanceKey,
  type NetworkConfig,
  readEntries,
  readInstances,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import type { rpc } from "@stellar/stellar-sdk";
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
];

/** One sentence for the shared entries that are gone or archived, nothing when they are all live. */
export function sharedProblem(entries: readonly EntryHealth[]): string | undefined {
  const gone = entries.filter((e) => e.state === "missing");
  const archived = entries.filter((e) => e.state === "archived");
  if (gone.length > 0)
    return `The test network no longer holds ${gone.map((e) => e.label).join(", ")}: it was probably reset, and the contract addresses pinned in the product need updating.`;
  if (archived.length > 0)
    return `The shared contracts' ${archived.map((e) => e.label).join(", ")} on the test network ${archived.length === 1 ? "is" : "are"} archived; anyone can restore them with carried restore (see carried restore --help), then run again.`;
  return undefined;
}

/** Read the shared contracts' instance and code entries once and report the first problem. */
export async function sharedContractsProblem(
  server: rpc.Server,
  network: NetworkConfig,
): Promise<string | undefined> {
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
    const code = instances.get(address)?.wasmHash;
    if (code)
      deps.push({
        label: `${label} (code)`,
        kind: "contract-code",
        codeHash: code,
        keyXdr: codeKey(code).toXDR("base64"),
        role,
      });
  }
  return sharedProblem((await readEntries(server, network, deps)).entries);
}
