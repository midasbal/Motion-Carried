import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { type Headroom, readHeadroom, type UnitFormat } from "../accounts/headroom.js";
import { contractsToCheck, readWasmHashes, type WasmHashes } from "../accounts/pins.js";
import { hasLimit, type PolicyDirectory, readAccountRules } from "../accounts/rules.js";
import { fetchContractWasmHash } from "../chain.js";
import { loadClassicAccount } from "../classic/account.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import type { NetworkConfig } from "../network.js";
import type { ClassicState, SmartState } from "./revalidate.js";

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
  },
): Promise<SmartState> {
  const [ledger, wasmHash, rules] = await Promise.all([
    server.getLatestLedger().then((l) => l.sequence),
    fetchContractWasmHash(server, account),
    readAccountRules(server, network, directory, account, source),
  ]);
  const headroom: Record<number, Headroom> = {};
  for (const rule of rules) {
    if (!hasLimit(rule)) continue;
    const policy = rule.policies.find((p) => p.kind === "spending-limit");
    if (!policy) continue;
    headroom[rule.id] = await readHeadroom(server, network, {
      policy: policy.address,
      account,
      ruleId: rule.id,
      source,
    });
  }
  const delegateAccounts: Record<string, ClassicAccountInfo> = {};
  if (opts.horizon) {
    const addresses = new Set<string>();
    for (const rule of rules)
      for (const s of rule.signers)
        if (s.kind === "delegated" && s.address.startsWith("G")) addresses.add(s.address);
    for (const address of addresses) {
      try {
        delegateAccounts[address] = await loadClassicAccount(opts.horizon, address);
      } catch {
        // An account that cannot be read is simply not rechecked; the enforcing simulation still decides.
      }
    }
  }
  // The code each contract of the treasury runs now, so the decode can compare it with the pins. A
  // node that cannot answer leaves it out: the decode then says the code was not checked.
  let wasmHashes: WasmHashes | undefined;
  try {
    wasmHashes = await readWasmHashes(server, contractsToCheck(rules, account));
  } catch {
    wasmHashes = undefined;
  }
  return {
    ledger,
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
  return { now: nowSeconds, account: await loadClassicAccount(horizon, account) };
}
