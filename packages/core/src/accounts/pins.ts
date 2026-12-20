import { Address, Contract, type rpc } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import type { LintContext } from "./linter.js";
import {
  isKnownBatchWasm,
  PINNED_TESTNET_CONTRACTS,
  pinnedContract,
  requireSupportedWasm,
} from "./registry.js";
import { type PolicyDirectory, type RuleView, readRule } from "./rules.js";

/**
 * Enforcement of the pinned contract code. The registry says which wasm hash each shared policy,
 * verifier and batch contract is expected to run; this file reads what the chain says they run and
 * refuses (or, for the decode, warns) on any difference. A check that cannot read the chain counts
 * as a failure, not as a pass.
 */

/** Wasm hash (lowercase hex) of the code each contract address runs, as read from the chain. */
export type WasmHashes = Readonly<Record<string, string>>;

/** What a pinned contract is relied on as. */
export type PinRole = "policy" | "verifier" | "batch" | "account";

export interface PinTarget {
  readonly address: string;
  readonly role: PinRole;
}

export interface PinProblem {
  readonly address: string;
  readonly role: PinRole;
  readonly kind: "changed" | "unreadable" | "not-reviewed";
  /** One plain sentence. */
  readonly message: string;
}

/** Reads the wasm hash of each address; the default asks the chain, tests supply their own. */
export type WasmHashReader = (addresses: readonly string[]) => Promise<WasmHashes>;

/** The chain held code this product did not pin, or could not be asked. Nothing was built or sent. */
export class PinnedContractRefused extends Error {
  readonly problems: readonly PinProblem[];
  constructor(problems: readonly PinProblem[]) {
    super(
      `A contract this treasury relies on is not the code this product has reviewed, so it refuses to go on: ${problems.map((p) => p.message).join(" ")}`,
    );
    this.name = "PinnedContractRefused";
    this.problems = problems;
  }
}

const key = (address: string): string => address.trim().toUpperCase();

/** Per node: addresses already read and when. Wasm hashes only change by an upgrade, so a short memory is enough. */
const memory = new WeakMap<rpc.Server, Map<string, { hash: string; at: number }>>();
const MEMORY_MS = 10 * 60 * 1000;

/**
 * The wasm hash of each address, read in one request and remembered per node for ten minutes (the
 * decode and the health check can use the memory). An enforcement that must see the code as it is
 * right now asks with `fresh`, which skips the memory. An address that is not a wasm contract,
 * does not exist or cannot be read is left out of the answer.
 */
export async function readWasmHashes(
  server: rpc.Server,
  addresses: readonly string[],
  options: { readonly fresh?: boolean } = {},
): Promise<WasmHashes> {
  const mem = memory.get(server) ?? new Map<string, { hash: string; at: number }>();
  memory.set(server, mem);
  const now = Date.now();
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const address of new Set(addresses.map((a) => a.trim()))) {
    const hit = options.fresh ? undefined : mem.get(key(address));
    if (hit && now - hit.at < MEMORY_MS) out[address] = hit.hash;
    else missing.push(address);
  }
  const valid = missing.filter((a) => {
    try {
      new Address(a);
      return true;
    } catch {
      return false;
    }
  });
  for (let i = 0; i < valid.length; i += 50) {
    const chunk = valid.slice(i, i + 50);
    const res = await server.getLedgerEntries(...chunk.map((a) => new Contract(a).getFootprint()));
    for (const entry of res.entries) {
      const data = entry.val.type === "contractData" ? entry.val.contractData : undefined;
      if (data?.val.type !== "scvContractInstance") continue;
      const exec = data.val.instance.executable;
      if (exec.type !== "contractExecutableWasm") continue;
      const address = Address.fromScAddress(data.contract).toString();
      const hash = toHex(exec.wasmHash.value);
      mem.set(key(address), { hash, at: now });
      const asked = chunk.find((a) => key(a) === key(address));
      if (asked !== undefined) out[asked] = hash;
    }
  }
  return out;
}

/** The reader that asks this node. */
export const chainReader =
  (server: rpc.Server, options: { readonly fresh?: boolean } = {}): WasmHashReader =>
  (addresses) =>
    readWasmHashes(server, addresses, options);

/** Why one contract is or is not the code the product reviewed; undefined when it is. */
export function pinProblem(target: PinTarget, hashes: WasmHashes): PinProblem | undefined {
  const { address, role } = target;
  const found = Object.entries(hashes).find(([a]) => key(a) === key(address))?.[1];
  const base = { address, role };
  const what =
    role === "policy"
      ? "policy"
      : role === "verifier"
        ? "signature verifier"
        : role === "batch"
          ? "batch payout contract"
          : "treasury account";
  if (found === undefined) {
    return {
      ...base,
      kind: "unreadable",
      message: `The ${what} ${address} could not be read from the network, so its code cannot be checked.`,
    };
  }
  if (role === "batch") {
    return isKnownBatchWasm(found)
      ? undefined
      : {
          ...base,
          kind: "changed",
          message: `The batch payout contract ${address} runs code ${found}, which is not a reviewed build of the batch contract.`,
        };
  }
  if (role === "account") {
    try {
      requireSupportedWasm(found);
      return undefined;
    } catch (e) {
      return { ...base, kind: "not-reviewed", message: e instanceof Error ? e.message : String(e) };
    }
  }
  const pinned = pinnedContract(address);
  if (!pinned || pinned.role !== role) {
    return {
      ...base,
      kind: "not-reviewed",
      message: `The ${what} ${address} is not one this product has reviewed.`,
    };
  }
  return found.toLowerCase() === pinned.wasmHash
    ? undefined
    : {
        ...base,
        kind: "changed",
        message: `The ${what} ${address} (the ${pinned.name}) now runs code ${found} instead of the reviewed ${pinned.wasmHash}.`,
      };
}

/** Every problem among the targets; empty when each one is the pinned code. */
export function pinProblems(targets: readonly PinTarget[], hashes: WasmHashes): PinProblem[] {
  const seen = new Set<string>();
  const out: PinProblem[] = [];
  for (const t of targets) {
    const id = `${t.role}:${key(t.address)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const p = pinProblem(t, hashes);
    if (p) out.push(p);
  }
  return out;
}

/**
 * Read the chain and throw `PinnedContractRefused` unless every target runs the code the product
 * reviewed. Fails closed: an unreadable contract is a refusal.
 */
export async function assertPinned(
  read: WasmHashReader,
  targets: readonly PinTarget[],
): Promise<void> {
  if (targets.length === 0) return;
  const hashes = await read([...new Set(targets.map((t) => t.address))]);
  const problems = pinProblems(targets, hashes);
  if (problems.length > 0) throw new PinnedContractRefused(problems);
}

/** The policy contracts a rule trusts, read from the account (one read per rule id). */
export async function policiesOfRules(
  server: rpc.Server,
  network: NetworkConfig,
  directory: PolicyDirectory,
  account: string,
  ruleIds: readonly number[],
  source: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const id of new Set(ruleIds)) {
    const rule = await readRule(server, network, directory, account, id, source);
    if (rule) out.push(...rule.policies.map((p) => p.address));
  }
  return out;
}

/**
 * The batch payout contracts among the contracts a set of rules is scoped to: the ones whose code
 * is the pinned batch build. A rule for such a contract covers only its root call, which is what
 * the linter needs to know to stop calling it a payout rule with no limit.
 */
export async function detectBatchContracts(
  read: WasmHashReader,
  rules: readonly RuleView[],
  account: string,
): Promise<string[]> {
  const contracts = [
    ...new Set(
      rules.flatMap((r) =>
        r.scope.kind === "call" && r.scope.contract !== account ? [r.scope.contract] : [],
      ),
    ),
  ];
  if (contracts.length === 0) return [];
  const hashes = await read(contracts);
  return contracts.filter((c) => {
    const h = hashes[c];
    return h !== undefined && isKnownBatchWasm(h);
  });
}

/**
 * What the linter needs to judge a live account: the current ledger (so an expired rule is seen)
 * and the batch contracts its rules are scoped to. Every reader of a live account lints with this.
 */
export async function liveLintContext(
  server: rpc.Server,
  account: string,
  rules: readonly RuleView[],
  read: WasmHashReader = chainReader(server),
): Promise<LintContext> {
  const [ledger, batchContracts] = await Promise.all([
    server.getLatestLedger().then((l) => l.sequence),
    detectBatchContracts(read, rules, account),
  ]);
  return { account, batchContracts, ledger };
}

/**
 * Every contract whose code the decode may need to compare with a pin when it describes a proposal
 * for a treasury with these rules: the shared policies and verifiers the product pins (a proposal may
 * add one), and the policies, signer verifiers and scoped contracts (batch contracts) of the rules.
 * Read their hashes with `readWasmHashes` and hand them to the decode as `wasmHashes`.
 */
export function contractsToCheck(rules: readonly RuleView[], account: string): string[] {
  const out = new Set<string>(PINNED_TESTNET_CONTRACTS.map((c) => c.address));
  out.add(account);
  for (const r of rules) {
    for (const p of r.policies) out.add(p.address);
    for (const s of r.signers) if (s.kind === "external") out.add(s.verifier);
    if (r.scope.kind === "call") out.add(r.scope.contract);
  }
  return [...out];
}
