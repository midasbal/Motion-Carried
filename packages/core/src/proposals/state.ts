import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { type Headroom, readHeadroom, type UnitFormat } from "../accounts/headroom.js";
import { hasLimit, type PolicyDirectory, readAccountRules } from "../accounts/rules.js";
import { fetchContractWasmHash } from "../chain.js";
import { loadClassicAccount } from "../classic/account.js";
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
  opts: { readonly units?: Readonly<Record<string, UnitFormat>> },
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
  return { ledger, wasmHash, rules, headroom, ...(opts.units ? { units: opts.units } : {}) };
}

/** Read a classic treasury's current state. */
export async function readClassicState(
  horizon: Horizon.Server,
  account: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<ClassicState> {
  return { now: nowSeconds, account: await loadClassicAccount(horizon, account) };
}
