import {
  Address,
  Operation,
  type rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromHex, toHex } from "../bytes.js";
import { freshAccount, readContract } from "../chain.js";
import { contractCodeOf, contractErrorFromEvents, explainError } from "../errors.js";
import type { NetworkConfig } from "../network.js";
import { address, sym, u32, vec } from "../scval.js";
import { type SignerRef, signerId } from "./signers.js";

/** The scope of a rule: which calls it can authorize. */
export type Scope =
  | { readonly kind: "default" }
  | { readonly kind: "call"; readonly contract: string }
  | { readonly kind: "create"; readonly wasmHash: string }
  | { readonly kind: "create-ref"; readonly owner: string; readonly tag: string };

export type PolicyKind = "threshold" | "weighted-threshold" | "spending-limit" | "unknown";

export interface PolicyView {
  readonly address: string;
  readonly kind: PolicyKind;
  /** Threshold policies: how many approvals (or how much weight) the rule needs. */
  readonly threshold?: number;
  /** Spending limit policies: the cap per period, in token base units. */
  readonly limit?: bigint;
  readonly periodLedgers?: number;
}

/** A rule as stored on the account, or as a template intends to create it. */
export interface RuleView {
  readonly id: number;
  readonly name: string;
  readonly scope: Scope;
  /** Last ledger the rule is valid for, or null when it never expires. */
  readonly validUntil: number | null;
  readonly signers: readonly SignerRef[];
  /**
   * Registry ids of the signers, aligned with `signers`, as the account reports them. A signer
   * that is removed and added again gets a new id, which is how a revived approval is noticed.
   */
  readonly signerIds?: readonly number[];
  readonly policies: readonly PolicyView[];
}

/** The policy contracts of a network, so a stored policy address can be told apart by kind. */
export interface PolicyDirectory {
  readonly threshold: string;
  readonly weightedThreshold: string;
  readonly spendingLimit: string;
}

export function policyKind(directory: PolicyDirectory, policy: string): PolicyKind {
  if (policy === directory.threshold) return "threshold";
  if (policy === directory.weightedThreshold) return "weighted-threshold";
  if (policy === directory.spendingLimit) return "spending-limit";
  return "unknown";
}

/** The rule type as the account's `ContextRuleType` argument. */
export function scopeScVal(scope: Scope): xdr.ScVal {
  switch (scope.kind) {
    case "default":
      return vec([sym("Default")]);
    case "call":
      return vec([sym("CallContract"), address(scope.contract)]);
    case "create":
      return vec([sym("CreateContract"), xdr.ScVal.scvBytes(fromHex(scope.wasmHash))]);
    case "create-ref":
      return vec([
        sym("CreateContractExternalRef"),
        address(scope.owner),
        xdr.ScVal.scvString(scope.tag),
      ]);
  }
}

/** Scopes compare on their meaning: addresses on their uppercase text, hashes as lowercase hex. */
const sameScope = (a: Scope, b: Scope): boolean => {
  const addr = (t: string): string => t.trim().toUpperCase();
  switch (a.kind) {
    case "default":
      return b.kind === "default";
    case "call":
      return b.kind === "call" && addr(a.contract) === addr(b.contract);
    case "create":
      return b.kind === "create" && a.wasmHash.toLowerCase() === b.wasmHash.toLowerCase();
    case "create-ref":
      return b.kind === "create-ref" && addr(a.owner) === addr(b.owner) && a.tag === b.tag;
  }
};

export { sameScope };

/** True when `scope` is the account's own address: the rule that governs the account itself. */
export const isGovernanceScope = (scope: Scope, account: string): boolean =>
  scope.kind === "default" || (scope.kind === "call" && scope.contract === account);

/**
 * How many distinct approvals the rule needs, or null when that cannot be known
 * from the stored data (a weighted threshold, an unknown policy).
 * - a threshold policy: its threshold;
 * - no policy at all: every signer of the rule (the account requires all of them);
 * - only a spending limit: one signer (the policy accepts any single authenticated signer).
 */
export function approvalsRequired(rule: RuleView): number | null {
  const thresholds = rule.policies.filter((p) => p.kind === "threshold");
  if (rule.policies.some((p) => p.kind === "weighted-threshold" || p.kind === "unknown")) {
    return null;
  }
  if (thresholds.length > 0) {
    return Math.max(...thresholds.map((p) => p.threshold ?? Number.POSITIVE_INFINITY));
  }
  if (rule.policies.length === 0) return rule.signers.length;
  return 1;
}

export const hasLimit = (rule: RuleView): boolean =>
  rule.policies.some((p) => p.kind === "spending-limit");

export const ruleLabel = (r: RuleView): string => `"${r.name}" (rule ${r.id})`;

// ---------------------------------------------------------------- reading

type Native = Record<string, unknown>;

function decodeSigner(raw: unknown): SignerRef {
  if (!Array.isArray(raw) || typeof raw[0] !== "string") throw new Error("Unreadable signer");
  if (raw[0] === "Delegated") return { kind: "delegated", address: String(raw[1]) };
  if (raw[0] === "External") {
    return {
      kind: "external",
      verifier: String(raw[1]),
      keyData: new Uint8Array(raw[2] as Uint8Array),
    };
  }
  throw new Error(`Unknown signer kind ${raw[0]}`);
}

function decodeScope(raw: unknown): Scope {
  if (!Array.isArray(raw) || typeof raw[0] !== "string") throw new Error("Unreadable rule scope");
  switch (raw[0]) {
    case "Default":
      return { kind: "default" };
    case "CallContract":
      return { kind: "call", contract: String(raw[1]) };
    case "CreateContract":
      return { kind: "create", wasmHash: toHex(raw[1] as Uint8Array) };
    case "CreateContractExternalRef":
      return { kind: "create-ref", owner: String(raw[1]), tag: String(raw[2]) };
    default:
      throw new Error(`Unknown rule scope ${raw[0]}`);
  }
}

/** Decode the account's `ContextRule` value. Policy parameters are filled in by `readAccountRules`. */
export function decodeContextRule(value: xdr.ScVal, directory: PolicyDirectory): RuleView {
  const n = scValToNative(value) as Native;
  const policies = (n.policies as unknown[]).map((p) => {
    const addr = String(p);
    return { address: addr, kind: policyKind(directory, addr) } satisfies PolicyView;
  });
  return {
    id: Number(n.id),
    name: String(n.name),
    scope: decodeScope(n.context_type),
    validUntil:
      n.valid_until === undefined || n.valid_until === null ? null : Number(n.valid_until),
    signers: (n.signers as unknown[]).map(decodeSigner),
    ...(Array.isArray(n.signer_ids) ? { signerIds: (n.signer_ids as unknown[]).map(Number) } : {}),
    policies,
  };
}

/** Read a rule's policy parameters from the policy contracts. */
async function withPolicyParams(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  account: string,
  rule: RuleView,
): Promise<RuleView> {
  const policies: PolicyView[] = [];
  for (const p of rule.policies) {
    if (p.kind === "threshold") {
      const t = await readContract(server, network, source, p.address, "get_threshold", [
        u32(rule.id),
        address(account),
      ]);
      policies.push({ ...p, threshold: Number(scValToNative(t)) });
    } else if (p.kind === "spending-limit") {
      const d = (await readContract(server, network, source, p.address, "get_spending_limit_data", [
        u32(rule.id),
        address(account),
      ]).then(scValToNative)) as Native;
      policies.push({
        ...p,
        limit: BigInt(d.spending_limit as bigint),
        periodLedgers: Number(d.period_ledgers),
      });
    } else {
      policies.push(p);
    }
  }
  return { ...rule, policies };
}

/** The account's `ContextRuleNotFound` error code. */
const CONTEXT_RULE_NOT_FOUND = 3000;

/**
 * One rule as the account stores it, or undefined when the id has no rule (ids of
 * removed rules are never reused). Only the contract's own error code 3000 counts as
 * "no such rule", read from the diagnostic events of the simulation; any other
 * failure is raised.
 */
async function readRuleValue(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  account: string,
  id: number,
): Promise<xdr.ScVal | undefined> {
  const tx = new TransactionBuilder(await freshAccount(server, source), {
    fee: "1000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: account,
        function: "get_context_rule",
        args: [u32(id)],
      }),
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if ("error" in sim) {
    const text = contractErrorFromEvents(sim.events) ?? sim.error;
    if (contractCodeOf(text) === CONTEXT_RULE_NOT_FOUND) return undefined;
    const why = explainError(text);
    throw new Error(`get_context_rule could not be read: ${why.message} (${why.name})`);
  }
  if (!sim.result) throw new Error("get_context_rule returned nothing");
  return sim.result.retval;
}

/**
 * Every rule of an account, with the parameters of the policies this product knows.
 * Rule ids are never reused, so removed rules leave gaps; the scan stops once it has
 * found as many rules as the account counts.
 */
export async function readAccountRules(
  server: rpc.Server,
  network: NetworkConfig,
  directory: PolicyDirectory,
  account: string,
  source: string,
): Promise<RuleView[]> {
  new Address(account);
  const count = Number(
    scValToNative(
      await readContract(server, network, source, account, "get_context_rules_count", []),
    ),
  );
  const rules: RuleView[] = [];
  const scanLimit = count + 256;
  for (let id = 0; rules.length < count && id < scanLimit; id++) {
    const value = await readRuleValue(server, network, source, account, id);
    if (value === undefined) continue;
    rules.push(
      await withPolicyParams(server, network, source, account, decodeContextRule(value, directory)),
    );
  }
  if (rules.length < count) {
    throw new Error(`The account reports ${count} rules but only ${rules.length} could be read`);
  }
  return rules;
}

export { signerId };
