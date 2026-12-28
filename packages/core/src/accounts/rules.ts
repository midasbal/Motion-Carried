import {
  Account,
  Address,
  Operation,
  type rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromHex, toHex } from "../bytes.js";
import { ContractReadError, readContract, simulate } from "../chain.js";
import { contractCodeOf, contractErrorFromEvents, explainError } from "../errors.js";
import type { NetworkConfig } from "../network.js";
import { isStandingOrderWasm } from "../orders/pin.js";
import { type OrderState, readOrderState } from "../orders/terms.js";
import { address, sym, u32, vec } from "../scval.js";
import { type SignerRef, signerId } from "./signers.js";
import { readWasmHashes } from "./wasm-hashes.js";

/** The scope of a rule: which calls it can authorize. */
export type Scope =
  | { readonly kind: "default" }
  | { readonly kind: "call"; readonly contract: string }
  | { readonly kind: "create"; readonly wasmHash: string }
  | { readonly kind: "create-ref"; readonly owner: string; readonly tag: string };

export type PolicyKind =
  | "threshold"
  | "weighted-threshold"
  | "spending-limit"
  /** A policy contract running the pinned standing order code, whatever its address. */
  | "standing-order"
  | "unknown";

/** One signer of a weighted threshold policy and the weight its approval carries. */
export interface SignerWeight {
  readonly signer: SignerRef;
  readonly weight: number;
}

export interface PolicyView {
  readonly address: string;
  readonly kind: PolicyKind;
  /** The account's id for this policy on this rule, as `remove_policy` names it; absent for a template. */
  readonly policyId?: number;
  /** Threshold policies: how many approvals (or how much total weight) the rule needs. */
  readonly threshold?: number;
  /** Weighted threshold policies: the weight of each signer, as the policy stores it. */
  readonly weights?: readonly SignerWeight[];
  /** Spending limit policies: the cap per period, in token base units. */
  readonly limit?: bigint;
  readonly periodLedgers?: number;
  /** Standing order policies: the order this rule holds, as the policy reports it. */
  readonly order?: OrderState;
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
 * as a plain count (a weighted threshold needs a total weight, not a count; an unknown policy
 * cannot be read). `requirementOf` says what a weighted rule needs.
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

/** What a rule with a weighted threshold policy needs, worked out from the weights the policy stores. */
export interface WeightedRequirement {
  /** The total weight the approvals must reach. */
  readonly threshold: number;
  /** The sum of every signer's weight. Below the threshold, the rule can never authorize anything. */
  readonly totalWeight: number;
  /** The fewest signers whose weights reach the threshold (heaviest first); null when none can. */
  readonly fewestSigners: number | null;
  /** True when a signer of the rule has no weight in the policy (it counts for nothing). */
  readonly unweighted: number;
}

/** The weighted requirement of a rule, or undefined when it has no readable weighted threshold policy. */
export function weightedRequirement(rule: RuleView): WeightedRequirement | undefined {
  const p = rule.policies.find((q) => q.kind === "weighted-threshold");
  if (!p || p.threshold === undefined || p.weights === undefined) return undefined;
  // The policy keeps a weight for every signer it was ever given; only the rule's current signers
  // can still approve, so a weight kept for a signer that left counts for nothing.
  const current = new Set(rule.signers.map((s) => signerId(s)));
  const weights = p.weights
    .filter((w) => current.has(signerId(w.signer)))
    .map((w) => w.weight)
    .sort((a, b) => b - a);
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  let sum = 0;
  let fewest: number | null = null;
  for (let i = 0; i < weights.length; i++) {
    sum += weights[i] as number;
    if (sum >= p.threshold) {
      fewest = i + 1;
      break;
    }
  }
  const weighted = new Set(p.weights.map((w) => signerId(w.signer)));
  return {
    threshold: p.threshold,
    totalWeight,
    fewestSigners: p.threshold < 1 ? 0 : fewest,
    unweighted: rule.signers.filter((s) => !weighted.has(signerId(s))).length,
  };
}

/**
 * What the rule needs, in a sentence: a count for a threshold (or no policy), the total weight for
 * a weighted threshold with the fewest signers that reach it, and an honest "cannot be read" for
 * a policy this product does not know. Never empty.
 */
export function requirementText(rule: RuleView): string {
  const w = weightedRequirement(rule);
  if (w) {
    const reach =
      w.fewestSigners === null
        ? "no combination of its signers can reach that"
        : `as few as ${w.fewestSigners} of its ${rule.signers.length} signers can reach it`;
    return `a total weight of ${w.threshold} (the signers' weights add up to ${w.totalWeight}; ${reach})`;
  }
  if (rule.policies.some((p) => p.kind === "weighted-threshold")) {
    return "a total weight its weighted policy decides (the weights could not be read)";
  }
  if (rule.policies.some((p) => p.kind === "unknown")) {
    return "whatever its policy contract decides (a policy this product does not know)";
  }
  const n = approvalsRequired(rule);
  return n === null
    ? "an amount that could not be worked out"
    : `${n} of ${rule.signers.length} approvals`;
}

export const hasLimit = (rule: RuleView): boolean =>
  rule.policies.some((p) => p.kind === "spending-limit");

/** A rule the proposal itself adds has no number yet (the projection gives it -1). */
export const ruleLabel = (r: RuleView): string =>
  r.id < 0 ? `"${r.name}" (a rule this change adds)` : `"${r.name}" (rule ${r.id})`;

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
  const policyIds = Array.isArray(n.policy_ids) ? (n.policy_ids as unknown[]).map(Number) : [];
  const policies = (n.policies as unknown[]).map((p, i) => {
    const addr = String(p);
    const policyId = policyIds[i];
    return {
      address: addr,
      kind: policyKind(directory, addr),
      ...(policyId === undefined ? {} : { policyId }),
    } satisfies PolicyView;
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

/** The signer weights a weighted threshold policy stores for a rule (it takes the rule as an argument). */
function decodeWeights(value: xdr.ScVal): SignerWeight[] {
  if (value.type !== "scvMap") throw new Error("The signer weights are not a map");
  return (value.map ?? []).map((e) => ({
    signer: decodeSigner(scValToNative(e.key)),
    weight: Number(scValToNative(e.val)),
  }));
}

/**
 * The policy contract said it holds nothing for this rule: its stored parameters are gone. That is
 * what a read sees when the rule was removed after the rule itself was read (the account removes
 * the rule's policy data with the rule); an expired rule keeps its data, so this is never the case
 * of a rule whose end has passed.
 */
class RuleGone extends Error {}

/** Read one policy parameter; "nothing installed for this rule" says the rule went away meanwhile. */
async function readParam(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  policy: string,
  fn: string,
  args: readonly xdr.ScVal[],
): Promise<xdr.ScVal> {
  try {
    return await readContract(server, network, source, policy, fn, args);
  } catch (e) {
    if (e instanceof ContractReadError && /NotInstalled/.test(e.reason.name)) throw new RuleGone();
    throw e;
  }
}

/** Read a rule's policy parameters from the policy contracts, all of them at once. */
async function withPolicyParams(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  account: string,
  rule: RuleView,
  ruleValue: xdr.ScVal,
  order?: (policy: PolicyView) => Promise<PolicyView>,
): Promise<RuleView> {
  const policies = await Promise.all(
    rule.policies.map(async (p): Promise<PolicyView> => {
      if (p.kind === "weighted-threshold") {
        const [t, w] = await Promise.all([
          readParam(server, network, source, p.address, "get_threshold", [
            u32(rule.id),
            address(account),
          ]),
          readParam(server, network, source, p.address, "get_signer_weights", [
            ruleValue,
            address(account),
          ]),
        ]);
        return { ...p, threshold: Number(scValToNative(t)), weights: decodeWeights(w) };
      }
      if (p.kind === "threshold") {
        const t = await readParam(server, network, source, p.address, "get_threshold", [
          u32(rule.id),
          address(account),
        ]);
        return { ...p, threshold: Number(scValToNative(t)) };
      }
      if (p.kind === "spending-limit") {
        const d = scValToNative(
          await readParam(server, network, source, p.address, "get_spending_limit_data", [
            u32(rule.id),
            address(account),
          ]),
        ) as Native;
        return {
          ...p,
          limit: BigInt(d.spending_limit as bigint),
          periodLedgers: Number(d.period_ledgers),
        };
      }
      return p.kind === "unknown" && order ? order(p) : p;
    }),
  );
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
  const tx = new TransactionBuilder(new Account(source, "0"), {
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
  const sim = await simulate(server, tx, {
    what: "Reading a rule of the account",
    target: account,
  });
  if ("error" in sim) {
    const text = contractErrorFromEvents(sim.events) ?? sim.error;
    if (contractCodeOf(text) === CONTEXT_RULE_NOT_FOUND) return undefined;
    throw new ContractReadError("get_context_rule", account, explainError(text));
  }
  if (!sim.result) throw new Error("get_context_rule returned nothing");
  return sim.result.retval;
}

/**
 * One rule by id, with its policy addresses and kinds but without the policies' parameters, or
 * undefined when no rule has that id. For callers that only need to know which contracts a rule trusts.
 */
export async function readRule(
  server: rpc.Server,
  network: NetworkConfig,
  directory: PolicyDirectory,
  account: string,
  id: number,
  source: string,
): Promise<RuleView | undefined> {
  const value = await readRuleValue(server, network, source, account, id);
  return value === undefined ? undefined : decodeContextRule(value, directory);
}

/** Rule ids read at once to begin with: a treasury has a handful, and ids of removed rules are never reused. */
const RULES_AT_ONCE = 8;
/** The most ids read at once, however long the scan has gone on. */
const RULES_AT_ONCE_MOST = 64;
/**
 * The highest rule id the scan will look at. Ids are never reused, so a treasury that has added and
 * removed rules for years (a standing order each) has gaps the scan must cross; past this bound the
 * read says so instead of going on for ever.
 */
export const RULE_SCAN_LIMIT = 1024;

/**
 * Every rule of an account, with the parameters of the policies this product knows (threshold,
 * weighted threshold with its signer weights, and spending limit) and the order a standing order
 * policy holds. Rule ids are never reused, so removed rules leave gaps; the scan reads the ids a few
 * at a time and stops after the group that found as many rules as the account counts. Each rule's
 * policies are read as soon as the rule is, and all at once.
 *
 * The reads are separate requests, so a rule can be removed between the read of the rule and the read
 * of its policy data; the whole read is then made again (a rule that really lacks its data keeps
 * failing and the failure is raised). A rule whose end has passed is a rule like any other here: the
 * account counts it and its policies keep their data until the rule is removed.
 */
export async function readAccountRules(
  server: rpc.Server,
  network: NetworkConfig,
  directory: PolicyDirectory,
  account: string,
  source: string,
): Promise<RuleView[]> {
  new Address(account);
  for (let attempt = 0; ; attempt++) {
    try {
      return await readRulesOnce(server, network, directory, account, source);
    } catch (e) {
      if (!(e instanceof RuleGone)) throw e;
      if (attempt >= 2) {
        throw new ContractReadError("get_context_rules_count", account, {
          kind: "unknown",
          name: "PolicyDataMissing",
          message:
            "A policy contract holds nothing for a rule the account lists, three reads in a row.",
        });
      }
    }
  }
}

async function readRulesOnce(
  server: rpc.Server,
  network: NetworkConfig,
  directory: PolicyDirectory,
  account: string,
  source: string,
): Promise<RuleView[]> {
  // The count and the first rules are asked together: a treasury has a handful of rules, so the
  // first group of ids almost always holds them all. An id that has no rule answers "not found".
  const countRead = readContract(server, network, source, account, "get_context_rules_count", []);
  // What the code of each policy this product does not know by address runs, asked once for each.
  const hashes = new Map<string, Promise<Readonly<Record<string, string>> | undefined>>();
  const hashOf = (policy: string): Promise<Readonly<Record<string, string>> | undefined> => {
    let h = hashes.get(policy);
    if (!h) {
      h = readWasmHashes(server, [policy]).catch(() => undefined);
      hashes.set(policy, h);
    }
    return h;
  };
  const order = async (p: PolicyView, ruleId: number): Promise<PolicyView> => {
    const read = await hashOf(p.address);
    if (!isStandingOrderWasm(read?.[p.address] ?? "")) return p;
    const state = await readParam(server, network, source, p.address, "get_order", [
      u32(ruleId),
      address(account),
    ]);
    return { ...p, kind: "standing-order", order: readOrderState(state) };
  };
  const one = async (id: number): Promise<RuleView | undefined> => {
    const value = await readRuleValue(server, network, source, account, id);
    if (value === undefined) return undefined;
    return withPolicyParams(
      server,
      network,
      source,
      account,
      decodeContextRule(value, directory),
      value,
      (p) => order(p, id),
    );
  };
  const group = (first: number, last: number): Promise<(RuleView | undefined)[]> =>
    Promise.all(Array.from({ length: last - first }, (_, i) => one(first + i)));
  const firstGroup = group(0, RULES_AT_ONCE);
  // If the count cannot be read, nothing else is wanted, and a failed group is not left unhandled.
  firstGroup.catch(() => undefined);
  const count = Number(scValToNative(await countRead));
  const rules: RuleView[] = [];
  // The windows grow while the scan is crossing gaps: a treasury with few removed rules is read in
  // the first group, one with many is not read one small group at a time.
  let size = RULES_AT_ONCE;
  let first = 0;
  while (rules.length < count && first < RULE_SCAN_LIMIT) {
    const last = Math.min(first + size, RULE_SCAN_LIMIT);
    const found = await (first === 0 ? firstGroup : group(first, last));
    for (const rule of found) if (rule) rules.push(rule);
    first = last;
    size = Math.min(size * 2, RULES_AT_ONCE_MOST);
  }
  if (rules.length < count) {
    throw new Error(
      `The account reports ${count} rules but only ${rules.length} could be read among the first ${RULE_SCAN_LIMIT} rule numbers`,
    );
  }
  return rules;
}

export { signerId };

/**
 * The setup rule 0 of a treasury made in handover mode while it is still held by a key outside the
 * team's rules: rule 0 is a Default rule, and one of its signers signs for no other rule. Until the
 * governance signers remove it, that key alone can authorize anything the treasury can do, so a
 * page must not invite anyone to fund the treasury. Undefined when there is no rule 0, or when it
 * is held only by signers the team's own rules also list.
 */
export function bootstrapHeldOutside(
  rules: readonly RuleView[],
): { readonly rule: RuleView; readonly holders: readonly SignerRef[] } | undefined {
  const zero = rules.find((r) => r.id === 0 && r.scope.kind === "default");
  if (!zero) return undefined;
  const team = new Set(rules.filter((r) => r.id !== 0).flatMap((r) => r.signers.map(signerId)));
  const holders = zero.signers.filter((s) => !team.has(signerId(s)));
  return holders.length === 0 ? undefined : { rule: zero, holders };
}
