import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { approxTime, type DecodedValue, fullValue } from "../format.js";
import { TESTNET } from "../network.js";
import { dateText, ordersOf, stateText, termsText, unsignedWarning } from "../orders/describe.js";
import { orderFindings } from "../orders/lint.js";
import {
  isStandingOrderWasm,
  STANDING_ORDER_WASM_HASH,
  standingOrderPolicy,
} from "../orders/pin.js";
import { type OrderTerms, readOrderParams } from "../orders/terms.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  addressOf,
  i128Of,
  listOf,
  nameHexOf,
  optionalLedgerOf,
  paramsOf,
  policyKindOf,
  ruleArgumentOf,
  scopeOf,
  signerOf,
  u32Of,
} from "./decode-read.js";
import {
  addr,
  amountOf,
  type CallEnv,
  codeHashOf,
  type DecodeContext,
  type DecodedOrderChange,
  type Effect,
  liveRule,
  mapEntries,
  type Pieces,
  type PolicyParams,
  readSigner,
  readSignerRef,
  readSignerScVal,
  type SignerReading,
  show,
  signerConcern,
  structFields,
  type TokenUnits,
  tokenAmount,
  validUntilText,
  wholeNumber,
} from "./decode-support.js";
import { lintRules } from "./linter.js";
import {
  productContracts,
  ruleScopeReachesPolicy,
  unsignedAccountRule,
  weakerThanGovernance,
} from "./policy-reach.js";
import { knownVerifierWasm } from "./registry.js";
import {
  isGovernanceScope,
  type PolicyView,
  policyKind,
  type RuleView,
  type Scope,
  weightedRequirement,
} from "./rules.js";
import { type SignerRef, signerId } from "./signers.js";
import { TESTNET_POLICIES } from "./template.js";
import { looseningFindings, thresholdDrift } from "./weakening.js";

/** The policy contracts this product knows how to read, by address. */
export const KNOWN_POLICIES: Readonly<Record<string, string>> = {
  [TESTNET_CONTRACTS.thresholdPolicy]: "approval threshold",
  [TESTNET_CONTRACTS.weightedThresholdPolicy]: "weighted approval threshold",
  [TESTNET_CONTRACTS.spendingLimitPolicy]: "spending limit",
};

const POWER_EXECUTE =
  "Runs a call as the treasury itself. This can move any amount from the treasury: no spending limit applies to it.";
const POWER_UPGRADE =
  "Replaces the treasury's code. The new code decides who can spend and how much; none of the current rules or limits apply to it afterwards.";

// ---------------------------------------------------------------- policies

interface PolicyReading {
  readonly name: string;
  readonly known: boolean;
  /** What the install parameters mean, in words. */
  readonly params: string;
  /** For a threshold policy: the number the parameters ask for. */
  readonly threshold?: number;
  /** For a standing order policy: the order the parameters ask for. */
  readonly order?: OrderTerms;
  /** The parameters as data, for a policy this product pins by address and parameters of the shape it declares. */
  readonly strict?: PolicyParams;
}

/** Read the install parameters of a policy the way the account stores them. */
function readPolicyText(
  policy: string,
  params: xdr.ScVal | undefined,
  token: string | undefined,
  env: CallEnv,
  orderShape = false,
): PolicyReading {
  const name = KNOWN_POLICIES[policy];
  const kind = policyKindOf(policy);
  const strict = kind === undefined ? undefined : paramsOf(kind, params);
  // A decode that was not given the chain's code hashes (an executed proposal is read from the
  // pool's stored copy, with no node asked) still recognises the one shared deployment of the
  // standing order policy by its pinned address. When the code hashes were read, they decide.
  const code =
    codeHashOf(policy, env.dctx.wasmHashes) ??
    (policy === standingOrderPolicy(TESTNET) ? STANDING_ORDER_WASM_HASH : undefined);
  if (!name && code !== undefined && isStandingOrderWasm(code)) {
    const terms = readOrderParams(params);
    if (terms && token !== undefined && orderShape) {
      return {
        name: "standing order",
        known: true,
        order: terms,
        ...(strict ? { strict } : {}),
        params: `${termsText(terms, (n) => tokenAmount(token, n, env.units))}.`,
      };
    }
    return {
      name: `unknown policy ${policy}`,
      known: false,
      params: `this is the standing order code, but ${
        terms && orderShape
          ? "it is on a rule with no single token to pay"
          : terms
            ? "the rule is not one the policy accepts (it needs no signers, no other policy and a scope of one token)"
            : "its parameters are not an order"
      }: parameters ${params ? show(params) : "(none)"}`,
    };
  }
  if (!name) {
    return {
      name: `unknown policy ${policy}`,
      known: false,
      params: `parameters ${params ? show(params) : "(none)"}`,
    };
  }
  try {
    const f = structFields(params);
    const threshold = f.get("threshold");
    const thresholdValue = strict?.kind === "threshold" ? strict.threshold : wholeNumber(threshold);
    if (policy === TESTNET_CONTRACTS.thresholdPolicy) {
      return {
        name,
        known: true,
        params: `${strict?.kind === "threshold" ? String(strict.threshold) : threshold ? show(threshold) : "?"} approvals needed`,
        ...(strict ? { strict } : {}),
        ...(thresholdValue === undefined ? {} : { threshold: thresholdValue }),
      };
    }
    if (policy === TESTNET_CONTRACTS.spendingLimitPolicy) {
      const limit = strict?.kind === "limit" ? strict.limit : amountOf(f.get("spending_limit"));
      const period =
        strict?.kind === "limit" ? strict.periodLedgers : wholeNumber(f.get("period_ledgers"));
      const amount =
        limit === undefined ? "an unreadable amount" : tokenAmount(token, limit, env.units);
      return {
        name,
        known: true,
        ...(strict ? { strict } : {}),
        params:
          period === undefined
            ? `at most ${amount} per an unreadable period`
            : `at most ${amount} per period of ${period} ledgers (${approxTime(period * (env.dctx.ledgerSeconds ?? 5))})`,
      };
    }
    const weights =
      strict?.kind === "weighted"
        ? strict.weights.map((w) => `${readSignerRef(w.signer).text} weight ${w.weight}`)
        : mapEntries(f.get("signer_weights")).map(
            (e) => `${readSignerScVal(e.key).text} weight ${show(e.val)}`,
          );
    return {
      name,
      known: true,
      ...(strict ? { strict } : {}),
      params: `total weight ${strict?.kind === "weighted" ? String(strict.threshold) : threshold ? show(threshold) : "?"} needed; ${weights.join("; ") || "no signers listed"}`,
    };
  } catch {
    return { name, known: true, params: `parameters ${params ? show(params) : "(none)"}` };
  }
}

function readPolicy(
  policy: string,
  params: xdr.ScVal | undefined,
  token: string | undefined,
  env: CallEnv,
  orderShape = false,
): PolicyReading {
  const reading = readPolicyText(policy, params, token, env, orderShape);
  const kind = policyKindOf(policy);
  const strict = kind === undefined ? undefined : paramsOf(kind, params);
  return strict ? { ...reading, strict } : reading;
}

/** Remember that a policy contract is named, for the pinned-code check, and warn when it is not a known one. */
function notePolicy(env: CallEnv, policy: string, known: boolean): void {
  env.into.named.push({ address: policy, role: "policy" });
  if (!known) {
    env.warn(
      "warning",
      "unknown-policy",
      `The policy ${policy} is not one this product knows how to read. It decides what the rule allows; read its code before approving.`,
    );
  }
}

// ---------------------------------------------------------------- scope of a new rule

interface NewRule {
  readonly scope: string;
  readonly scopeValues: DecodedValue[];
  readonly scopeRef: Scope | undefined;
  readonly isDefault: boolean;
  readonly callToken: string | undefined;
}

/**
 * What a rule scoped to one contract covers, in words: the treasury itself, a token by its code
 * (XLM for the network's own asset) with its address, or any other contract by its address.
 */
function onlyCallsTo(contract: string, account: string, units: TokenUnits): string {
  if (contract === account) return `only calls to the treasury itself (${contract})`;
  const symbol = units[contract]?.symbol;
  return symbol === undefined
    ? `only calls to contract ${contract}`
    : `only calls to the token ${symbol} (contract ${contract})`;
}

/** The `ContextRuleType` argument: Default, CallContract(c), CreateContract(hash) or an external ref. */
function readScope(v: xdr.ScVal | undefined, account: string, units: TokenUnits): NewRule {
  try {
    const raw = v ? (scValToNative(v) as unknown) : undefined;
    if (Array.isArray(raw)) {
      switch (raw[0]) {
        case "Default":
          return {
            scope: "Default: every call that no more specific rule covers",
            scopeValues: [],
            scopeRef: { kind: "default" },
            isDefault: true,
            callToken: undefined,
          };
        case "CallContract": {
          const c = String(raw[1]);
          return {
            scope: onlyCallsTo(c, account, units),
            scopeValues: [fullValue("contract", c)],
            scopeRef: { kind: "call", contract: c },
            isDefault: false,
            callToken: c,
          };
        }
        case "CreateContract": {
          const hash = raw[1] instanceof Uint8Array ? toHex(raw[1]) : String(raw[1]);
          return {
            scope: `only creating contracts from code ${hash}`,
            scopeValues: [fullValue("hash", hash)],
            scopeRef: { kind: "create", wasmHash: hash },
            isDefault: false,
            callToken: undefined,
          };
        }
        case "CreateContractExternalRef":
          return {
            scope: `only creating contracts for owner ${String(raw[1])} with tag ${String(raw[2])}`,
            scopeValues: [fullValue("contract", String(raw[1]))],
            scopeRef: { kind: "create-ref", owner: String(raw[1]), tag: String(raw[2]) },
            isDefault: false,
            callToken: undefined,
          };
      }
    }
  } catch {
    // fall through to the raw text
  }
  return {
    scope: `an unreadable scope ${v ? show(v) : "(missing)"}`,
    scopeValues: [],
    scopeRef: undefined,
    isDefault: false,
    callToken: undefined,
  };
}

// ---------------------------------------------------------------- signers added or removed

/** Add a critical warning for each added signer whose approval is decided by code nobody has reviewed. */
function warnAddedSigners(env: CallEnv, readings: readonly SignerReading[], where: string): void {
  for (const s of readings) {
    const concern = s.ref ? signerConcern(s.ref) : undefined;
    if (!concern || !s.ref) continue;
    if (s.ref.kind === "external")
      env.into.named.push({ address: s.ref.verifier, role: "verifier" });
    env.warn(
      "critical",
      concern.code === "unknown-verifier" ? "unknown-verifier-signer" : "contract-delegate-signer",
      `Governance adds the signer ${s.text} to ${where}, but ${concern.why}`,
    );
  }
}

function describeRemovedSigner(
  env: CallEnv,
  ruleArg: xdr.ScVal | undefined,
  idArg: xdr.ScVal | undefined,
): { text: string; values: DecodedValue[] } {
  const idText = idArg ? show(idArg) : "?";
  const rule = liveRule(wholeNumber(ruleArg), env.dctx);
  const at = rule?.signerIds?.findIndex((x) => String(x) === idText) ?? -1;
  const signer = at >= 0 ? rule?.signers[at] : undefined;
  if (!signer) {
    if (env.dctx.rules !== undefined) {
      env.warn(
        "warning",
        "signer-not-found",
        `No signer with number ${idText} is on ${ruleLabelOf(ruleArg, env.dctx)} as the account stores it, so this call would fail or remove something other than what it names.`,
      );
    }
    return { text: `signer number ${idText}`, values: [] };
  }
  const reading = readSignerRef(signer);
  return { text: `signer number ${idText} (${reading.text})`, values: [reading.value] };
}

function ruleLabelOf(id: xdr.ScVal | undefined, dctx: DecodeContext): string {
  const rule = liveRule(wholeNumber(id), dctx);
  return rule ? `rule ${rule.id} "${rule.name}"` : `rule ${id ? show(id) : "?"}`;
}

// ---------------------------------------------------------------- calls on the treasury itself

type Describer = (env: CallEnv) => void;

/** The items of a `Vec<Val>` argument, or undefined when it is not a vector. */
const vecItems = (v: xdr.ScVal | undefined): readonly xdr.ScVal[] | undefined =>
  v?.type === "scvVec" ? (v.vec ?? []) : undefined;

/**
 * The arguments of each policy setter in call order, named as the policy contracts declare them.
 * Every read of a setter's arguments goes through these names, so a setter with another shape
 * (the weight setter takes a signer first) can never be read with another setter's positions.
 */
const SETTER_ARGS = {
  set_threshold: ["threshold", "context_rule", "smart_account"],
  set_spending_limit: ["spending_limit", "context_rule", "smart_account"],
  set_signer_weight: ["signer", "weight", "context_rule", "smart_account"],
} as const satisfies Readonly<Record<string, readonly string[]>>;

type SetterArgs = Readonly<Record<string, xdr.ScVal | undefined>>;

/** The arguments of a setter call by name, or undefined when the call is not a setter with its argument count. */
function setterArgs(fn: string, args: readonly xdr.ScVal[]): SetterArgs | undefined {
  if (!Object.hasOwn(SETTER_ARGS, fn)) return undefined;
  const names: readonly string[] = SETTER_ARGS[fn as keyof typeof SETTER_ARGS];
  if (args.length !== names.length) return undefined;
  return Object.fromEntries(names.map((name, i) => [name, args[i]]));
}

/**
 * A rule scoped to the treasury cannot call a policy contract directly (the call is not one on the
 * treasury), so a change of a threshold or a limit is made through the treasury's own `execute`,
 * which calls the policy as the treasury. When the target is a policy this product knows, the
 * function is one of its setters and the arguments have the setter's shape, the call is read as the
 * setter it is, with one plain warning that it is made through execute. Anything else stays a
 * critical power call.
 */
function wrappedPolicySetter(env: CallEnv): boolean {
  const a = env.args;
  const target = addr(a[0]);
  const fn = a[1] && a[1].type === "scvSymbol" ? a[1].value.toString() : undefined;
  const inner = vecItems(a[2]);
  if (!fn || !inner || KNOWN_POLICIES[target] === undefined) return false;
  if (!isPolicySetter(target, fn, inner)) return false;
  env.warn(
    "warning",
    "policy-call-via-execute",
    `This change is made through the treasury's execute call, which runs ${fn} on the policy ${target} as the treasury itself: a rule scoped to the treasury cannot call a policy directly. Only this setter on a policy this product knows is run.`,
  );
  describePolicyCall({ ...env, contract: target, fn, args: inner, viaExecute: true });
  return true;
}

const describeExecute: Describer = (env) => {
  const a = env.args;
  if (wrappedPolicySetter(env)) return;
  const target = addr(a[0]);
  const targetFn = a[1] ? show(a[1]).replaceAll('"', "") : "(missing)";
  env.push("power", `POWER CALL: execute ${targetFn} on ${target} as the treasury.${env.under}`, [
    fullValue("contract", target),
  ]);
  env.warn(
    "critical",
    "execute-moves-any-amount",
    `${POWER_EXECUTE} This proposal runs ${targetFn} on ${target} with arguments ${a[2] ? show(a[2]) : "(none)"}.`,
  );
};

const describeUpgrade: Describer = (env) => {
  const hash = env.args[0] ? show(env.args[0]).replaceAll('"', "") : "(missing)";
  env.push("power", `POWER CALL: replace the treasury's code with ${hash}.${env.under}`, [
    fullValue("hash", hash),
  ]);
  env.warn("critical", "upgrade-replaces-code", `${POWER_UPGRADE} New code hash: ${hash}.`);
};

const describeAddSigner: Describer = (env) => {
  const a = env.args;
  const ref = signerOf(a[1]);
  const s = ref ? readSignerRef(ref) : readSignerScVal(a[1]);
  const rule = u32Of(a[0]);
  if (ref && rule !== undefined && a.length === 2) {
    env.changes({ kind: "add-signer", rule, signer: ref });
  }
  env.push("governance", `Add signer ${s.text} to ${ruleLabelOf(a[0], env.dctx)}.${env.under}`, [
    s.value,
  ]);
  warnAddedSigners(env, [s], ruleLabelOf(a[0], env.dctx));
  const ruleId = wholeNumber(a[0]);
  if (s.ref && ruleId !== undefined) {
    env.into.effects.push({ kind: "add-signer", ruleId, signer: s.ref });
  }
};

const describeBatchAddSigner: Describer = (env) => {
  const a = env.args;
  let readings: SignerReading[] = [];
  const refs = listOf(a[1], signerOf);
  const rule = u32Of(a[0]);
  if (refs && rule !== undefined && a.length === 2) {
    env.changes({ kind: "add-signers", rule, signers: refs });
  }
  if (refs) {
    readings = refs.map(readSignerRef);
  } else {
    try {
      const items = a[1] ? (scValToNative(a[1]) as unknown[]) : [];
      readings = items.map((x) => readSigner(x));
    } catch {
      // keep the generic wording
    }
  }
  const list = readings.length > 0 ? readings.map((r) => r.text).join(", ") : "several signers";
  env.push(
    "governance",
    `Add signers ${list} to ${ruleLabelOf(a[0], env.dctx)}.${env.under}`,
    readings.map((r) => r.value),
  );
  warnAddedSigners(env, readings, ruleLabelOf(a[0], env.dctx));
  const ruleId = wholeNumber(a[0]);
  if (ruleId !== undefined) {
    for (const r of readings) {
      if (r.ref) env.into.effects.push({ kind: "add-signer", ruleId, signer: r.ref });
    }
  }
};

const describeRemoveSigner: Describer = (env) => {
  const a = env.args;
  const r = describeRemovedSigner(env, a[0], a[1]);
  const rule = u32Of(a[0]);
  const signerNumber = u32Of(a[1]);
  if (rule !== undefined && signerNumber !== undefined && a.length === 2) {
    env.changes({ kind: "remove-signer", rule, signerId: signerNumber });
  }
  env.push(
    "governance",
    `Remove ${r.text} from ${ruleLabelOf(a[0], env.dctx)}.${env.under}`,
    r.values,
  );
  const ruleId = wholeNumber(a[0]);
  const registryId = wholeNumber(a[1]);
  if (ruleId !== undefined && registryId !== undefined) {
    env.into.effects.push({ kind: "remove-signer", ruleId, signerRegistryId: registryId });
  }
  env.into.uncheckedGovernance = true;
};

const describeAddPolicy: Describer = (env) => {
  const a = env.args;
  const policy = addr(a[1]);
  const rule = liveRule(wholeNumber(a[0]), env.dctx);
  const token = rule?.scope.kind === "call" ? rule.scope.contract : undefined;
  const p = readPolicy(policy, a[2], token, env);
  const ruleNumber = u32Of(a[0]);
  const policyAddress = addressOf(a[1]);
  if (ruleNumber !== undefined && policyAddress !== undefined && p.strict && a.length === 3) {
    env.changes({
      kind: "add-policy",
      rule: ruleNumber,
      policy: policyAddress,
      params: p.strict,
    });
  }
  env.push(
    "governance",
    `Add ${p.name}${p.known ? ` ${policy}` : ""} to ${ruleLabelOf(a[0], env.dctx)}: ${p.params}.${env.under}`,
    [fullValue("policy", policy, p.name)],
  );
  notePolicy(env, policy, p.known);
  const ruleId = wholeNumber(a[0]);
  if (ruleId !== undefined) {
    env.into.effects.push({
      kind: "add-policy",
      ruleId,
      policy,
      ...(p.threshold === undefined ? {} : { threshold: p.threshold }),
    });
  }
};

/** The policy a `remove_policy` names: by kind and address when the live rule is known. */
const describeRemovePolicy: Describer = (env) => {
  const a = env.args;
  const policyId = wholeNumber(a[1]);
  const strictRule = u32Of(a[0]);
  const strictPolicyId = u32Of(a[1]);
  if (strictRule !== undefined && strictPolicyId !== undefined && a.length === 2) {
    env.changes({ kind: "remove-policy", rule: strictRule, policyId: strictPolicyId });
  }
  const rule = liveRule(wholeNumber(a[0]), env.dctx);
  const found = rule?.policies.find((p) => p.policyId === policyId);
  const label = ruleLabelOf(a[0], env.dctx);
  if (found) {
    const name =
      KNOWN_POLICIES[found.address] ??
      (found.kind === "standing-order" ? "standing order policy" : "unknown policy");
    env.push(
      "governance",
      `Remove the ${name} at ${found.address} (policy number ${policyId}) from ${label}.${env.under}`,
      [fullValue("policy", found.address, name)],
    );
    if (found.kind === "spending-limit") {
      env.warn(
        "warning",
        "removes-spending-limit",
        `Removing the spending limit from ${label} leaves that rule with no limit: its approvers could move any amount of the token.`,
      );
    }
    if (policyId !== undefined && rule) {
      env.into.effects.push({ kind: "remove-policy", ruleId: rule.id, policyId });
    }
  } else {
    env.push(
      "governance",
      `Remove policy number ${a[1] ? show(a[1]) : "?"} from ${label}.${env.under}`,
    );
    if (env.dctx.rules !== undefined) {
      env.warn(
        "warning",
        "policy-not-found",
        `No policy with number ${a[1] ? show(a[1]) : "?"} is on ${label} as the account stores it, so this call would fail or remove something other than what it names.`,
      );
    }
  }
  env.into.uncheckedGovernance = true;
};

/**
 * The lines and the warnings of a rule that creates a standing order: when the rule ends beside
 * when the first payment is due, what anyone may now do, and what the treasury can pay out
 * without anyone signing for each payment.
 */
function describeNewOrder(
  env: CallEnv,
  order: OrderTerms,
  token: string,
  validUntil: xdr.ScVal | undefined,
): void {
  const amount = (n: bigint): string => tokenAmount(token, n, env.units);
  const until = validUntil && validUntil.type !== "scvVoid" ? wholeNumber(validUntil) : undefined;
  const { ledger, closeTime } = env.dctx;
  const seconds = env.dctx.ledgerSeconds ?? 5;
  const ends =
    until !== undefined && ledger !== undefined && closeTime !== undefined && until >= ledger
      ? BigInt(closeTime) + BigInt(until - ledger) * BigInt(seconds)
      : undefined;
  const lastDue = order.firstDue + BigInt(order.payments - 1) * order.periodSeconds;
  const first = `the first payment is due from ${dateText(order.firstDue)}`;
  if (until === undefined) {
    env.push(
      "governance",
      `The rule ends: never (the order stops by itself after its last payment); ${first}.`,
      [],
      1,
    );
  } else {
    const when =
      ends !== undefined
        ? `ledger ${until}, expected ${dateText(ends)}`
        : ledger !== undefined && until < ledger
          ? `ledger ${until} (already passed)`
          : `ledger ${until} (its date is not known here)`;
    env.push("governance", `The rule ends: at ${when}; ${first}.`, [], 1);
    if ((ledger !== undefined && until < ledger) || (ends !== undefined && ends < order.firstDue)) {
      env.warn(
        "warning",
        "standing-order-ends-before-first-payment",
        `The rule ends at ledger ${until}${ends !== undefined ? ` (expected ${dateText(ends)})` : ""}, before the first payment is due (${dateText(order.firstDue)}). The order would be accepted and could never pay. Give the rule a later end, or none.`,
      );
    } else if (ends !== undefined && ends < lastDue) {
      const payable = (ends - order.firstDue) / order.periodSeconds + 1n;
      env.warn(
        "warning",
        "standing-order-ends-before-last-payment",
        `The rule ends at ledger ${until} (expected ${dateText(ends)}), before the last payment is due (${dateText(lastDue)}). Only ${payable} of the ${order.payments} payments could be made.`,
      );
    }
  }
  env.warn(
    "warning",
    "standing-order-unsigned",
    unsignedWarning(order, token, amount, env.dctx.rules ?? [], seconds),
  );
}

/** A standing order a call adds to the treasury: the token it pays, and its terms (the payee among them). */
export interface AddedOrder {
  readonly token: string;
  readonly terms: OrderTerms;
}

/**
 * The standing orders an `add_context_rule` call on the treasury installs: a rule scoped on one
 * token with no signers and one policy whose parameters have the shape of an order. The same
 * reading as the decode's, by shape alone (whichever contract the policy is), so a payee cannot
 * be hidden from a check by pointing the rule at code this product does not know.
 */
export function ordersAddedBy(call: SetterCall, account: string): AddedOrder[] {
  if (call.contract !== account || call.function !== "add_context_rule") return [];
  const [scope, , , signers, policies] = call.args;
  const token = readScope(scope, account, {}).callToken;
  const entries = mapEntries(policies);
  const none = signers?.type === "scvVec" ? (signers.vec ?? []).length === 0 : false;
  if (token === undefined || !none || entries.length !== 1) return [];
  const terms = readOrderParams(entries[0]?.val);
  return terms ? [{ token, terms }] : [];
}

/**
 * What `add_context_rule` changes, as data, once the call has been read: the change itself when the
 * scope, name, expiry, signers and every policy's parameters are of the shapes the contracts
 * declare, and what it does to standing orders by the shape of each policy's parameters alone.
 */
function recordNewRule(
  env: CallEnv,
  a: readonly xdr.ScVal[],
  signers: readonly SignerRef[] | undefined,
  readings: readonly { readonly policy: string; readonly strict?: PolicyParams }[],
): void {
  const scope = scopeOf(a[0]);
  const nameHex = nameHexOf(a[1]);
  const until = optionalLedgerOf(a[2]);
  const policyList = a[4];
  if (
    a.length === 5 &&
    scope !== undefined &&
    nameHex !== undefined &&
    until !== undefined &&
    signers !== undefined &&
    policyList?.type === "scvMap" &&
    readings.length === (policyList.map ?? []).length &&
    readings.every((r) => r.strict !== undefined)
  ) {
    env.changes({
      kind: "add-rule",
      scope,
      nameHex,
      until,
      signers,
      policies: readings.map((r) => ({
        policy: r.policy,
        params: r.strict as PolicyParams,
      })),
    });
  }
  if (a.length !== 5 || policyList?.type !== "scvMap") return;
  const ends = a[2]?.type === "scvVoid" ? "-" : until === undefined ? "?" : String(until);
  const items: DecodedOrderChange[] = [];
  for (const e of policyList.map ?? []) {
    const policy = addressOf(e.key) ?? "?";
    const terms = readOrderParams(e.val);
    if (terms) {
      items.push({
        kind: "add",
        nameHex: nameHex ?? "?",
        policy,
        payee: terms.payee,
        amount: String(terms.amount),
        periodSeconds: String(terms.periodSeconds),
        payments: String(terms.payments),
        firstDue: String(terms.firstDue),
        ends,
      });
    } else if (e.val.type === "scvMap" && (e.val.map ?? []).some(namesPayee)) {
      items.push({ kind: "unreadable", policy });
    }
  }
  if (items.length > 0) env.orders(items);
}

/** True for a struct entry keyed by the symbol `payee`. */
const namesPayee = (e: xdr.ScMapEntry): boolean =>
  e.key.type === "scvSymbol" && e.key.value.toString() === "payee";

const describeAddContextRule: Describer = (env) => {
  const a = env.args;
  const scope = readScope(a[0], env.account, env.units);
  const name = a[1] ? show(a[1]) : "(unnamed)";
  const signers: SignerReading[] = [];
  const signerRefs = listOf(a[3], signerOf);
  if (signerRefs) {
    for (const ref of signerRefs) signers.push(readSignerRef(ref));
  } else {
    try {
      for (const s of a[3] ? (scValToNative(a[3]) as unknown[]) : []) signers.push(readSigner(s));
    } catch {
      // an unreadable list is shown as no signers and flagged below
    }
  }
  env.push(
    "governance",
    `Add a new rule named ${name}. Scope: ${scope.scope}; ${validUntilText(a[2], env.dctx)}.${env.under}`,
    scope.scopeValues,
  );
  for (const s of signers) env.push("governance", `Signer: ${s.text}`, [s.value], 1);
  if (signers.length === 0) env.push("governance", "Signers: none", [], 1);
  warnAddedSigners(env, signers, `the new rule ${name}`);
  const policyEntries = mapEntries(a[4]);
  const orderShape =
    signers.length === 0 && scope.callToken !== undefined && policyEntries.length === 1;
  const readings = policyEntries.map((e) => {
    const policy = addr(e.key);
    return { policy, ...readPolicy(policy, e.val, scope.callToken, env, orderShape) };
  });
  recordNewRule(env, a, signerRefs, readings);
  for (const r of readings) {
    env.push(
      "governance",
      `Policy: ${r.name} (${r.policy}): ${r.params}`,
      [fullValue("policy", r.policy, r.name)],
      1,
    );
    notePolicy(env, r.policy, r.known);
  }
  const orderReading = readings.find((r) => r.order !== undefined);
  if (orderReading?.order && scope.callToken !== undefined) {
    describeNewOrder(env, orderReading.order, scope.callToken, a[2]);
  }
  if (readings.length === 0) env.push("governance", "Policies: none", [], 1);
  if (scope.isDefault && signers.length > 0) {
    env.warn(
      "critical",
      readings.length === 0 ? "default-rule-without-policy" : "default-rule-scope",
      readings.length === 0
        ? `This rule has the Default scope and no policy, so its signers can authorize any call: it applies to every call that no more specific rule covers, with no approval threshold and no spending limit. Signers: ${signers.map((s) => s.text).join(", ")}.`
        : "This rule has the Default scope: it applies to every call that no more specific rule covers, including the treasury's own execute and upgrade and a token approve, which no spending limit stops. Its policies decide only how many of its signers must agree. Scope it to the account or to one token instead.",
    );
  }
  if (scope.scopeRef !== undefined) {
    const until = a[2] && a[2].type !== "scvVoid" ? wholeNumber(a[2]) : undefined;
    const token = scope.callToken;
    const policies: PolicyView[] = readings.map((r) => ({
      address: r.policy,
      kind:
        r.order !== undefined && token !== undefined
          ? "standing-order"
          : policyKind(TESTNET_POLICIES, r.policy),
      ...(r.threshold === undefined ? {} : { threshold: r.threshold }),
      ...(r.order !== undefined && token !== undefined
        ? {
            order: {
              token,
              payee: r.order.payee,
              amount: r.order.amount,
              periodSeconds: r.order.periodSeconds,
              payments: r.order.payments,
              paymentsLeft: r.order.payments,
              nextDue: r.order.firstDue,
            },
          }
        : {}),
    }));
    const added: RuleView = {
      id: -1 - env.into.effects.filter((e) => e.kind === "add-rule").length,
      name: a[1] ? show(a[1]).replaceAll('"', "") : "",
      scope: scope.scopeRef,
      validUntil: until ?? null,
      signers: signers.flatMap((s) => (s.ref ? [s.ref] : [])),
      policies,
    };
    const live = env.dctx.rules ?? [];
    if (
      added.scope.kind === "call" &&
      ruleScopeReachesPolicy(added, productContracts(live)) &&
      weakerThanGovernance(added, live, env.account)
    ) {
      env.warn(
        "critical",
        "rule-reaches-policy",
        `This rule is scoped on a policy or verifier contract (${added.scope.contract}) and would need fewer approvals than governance. Its signers could then call that policy's setters directly and change a threshold or a spending limit, and so rewrite what governance and the payout rules require. Scope it to the account or to one token.`,
      );
    }
    if (unsignedAccountRule(added, env.account)) {
      env.warn(
        "critical",
        "unsigned-default",
        `This rule covers ${added.scope.kind === "default" ? "every call that no more specific rule covers" : "the treasury itself"} and has ${added.signers.length === 0 ? "no signers" : "only policies this product cannot read"}: whatever its policies accept authorizes any call that scope covers, with no approval of a person.`,
      );
    }
    env.into.effects.push({ kind: "add-rule", rule: added });
  }
};

const describeRemoveContextRule: Describer = (env) => {
  const a = env.args;
  const live = liveRule(wholeNumber(a[0]), env.dctx);
  const held = live ? ordersOf([live])[0] : undefined;
  env.push("governance", `Remove ${ruleLabelOf(a[0], env.dctx)}.${env.under}`);
  const removed = u32Of(a[0]);
  if (a.length === 1) {
    env.orders([{ kind: "remove", rule: removed === undefined ? "?" : String(removed) }]);
    if (removed !== undefined) env.changes({ kind: "remove-rule", rule: removed });
  }
  if (held) {
    const amount = (n: bigint): string => tokenAmount(held.order.token, n, env.units);
    env.push(
      "governance",
      held.order.paymentsLeft === 0
        ? `This removes a standing order that has finished: all ${held.order.payments} payments were made.`
        : `This cancels the standing order on that rule: ${held.order.paymentsLeft} of its ${held.order.payments} payments (${amount(held.order.amount * BigInt(held.order.paymentsLeft))}) will never be sent. It was: ${stateText(held.order, amount)}.`,
      [],
      1,
    );
  }
  const ruleId = wholeNumber(a[0]);
  if (ruleId !== undefined) env.into.effects.push({ kind: "remove-rule", ruleId });
  env.into.uncheckedGovernance = true;
};

const describeRename: Describer = (env) => {
  const a = env.args;
  const renamed = u32Of(a[0]);
  const nameHex = nameHexOf(a[1]);
  if (renamed !== undefined && nameHex !== undefined && a.length === 2) {
    env.changes({ kind: "rename-rule", rule: renamed, nameHex });
  }
  env.push(
    "governance",
    `Rename ${ruleLabelOf(a[0], env.dctx)} to ${a[1] ? show(a[1]) : "?"}.${env.under}`,
  );
};

const describeValidUntil: Describer = (env) => {
  const a = env.args;
  const expiring = u32Of(a[0]);
  const until = optionalLedgerOf(a[1]);
  if (expiring !== undefined && until !== undefined && a.length === 2) {
    env.changes({ kind: "set-expiry", rule: expiring, until });
  }
  env.push(
    "governance",
    `Change the expiry of ${ruleLabelOf(a[0], env.dctx)}: ${validUntilText(a[1], env.dctx)}.${env.under}`,
  );
  const ruleId = wholeNumber(a[0]);
  if (ruleId !== undefined) {
    const ledger = a[1] && a[1].type !== "scvVoid" ? wholeNumber(a[1]) : undefined;
    env.into.effects.push({ kind: "set-expiry", ruleId, ledger: ledger ?? null });
  }
  env.into.uncheckedGovernance = true;
};

const SELF_CALLS: Readonly<Record<string, Describer>> = {
  execute: describeExecute,
  upgrade: describeUpgrade,
  add_signer: describeAddSigner,
  batch_add_signer: describeBatchAddSigner,
  remove_signer: describeRemoveSigner,
  add_policy: describeAddPolicy,
  remove_policy: describeRemovePolicy,
  add_context_rule: describeAddContextRule,
  remove_context_rule: describeRemoveContextRule,
  update_context_rule_name: describeRename,
  update_context_rule_valid_until: describeValidUntil,
};

/** Read a call the treasury makes on itself: signers, rules, policies, upgrade and execute. */
export function describeSelfCall(env: CallEnv): void {
  const describer = SELF_CALLS[env.fn];
  if (describer) {
    describer(env);
    return;
  }
  env.push(
    "governance",
    `Call ${env.fn} on the treasury itself with ${env.args.map(show).join(", ") || "no arguments"}.${env.under}`,
  );
}

// ---------------------------------------------------------------- calls on a policy contract

/** The rule a policy call is given as an argument, as far as it can be read. */
interface ArgRule {
  readonly id?: number;
  readonly name?: string;
  readonly signers?: readonly SignerRef[];
  readonly policies?: readonly string[];
}

function readArgRule(v: xdr.ScVal | undefined): ArgRule {
  try {
    const n = v ? (scValToNative(v) as Record<string, unknown>) : {};
    const signers = Array.isArray(n.signers)
      ? (n.signers as unknown[]).flatMap((s) => {
          const ref = readSigner(s).ref;
          return ref ? [ref] : [];
        })
      : undefined;
    return {
      ...(n.id === undefined ? {} : { id: Number(n.id) }),
      ...(n.name === undefined ? {} : { name: String(n.name) }),
      ...(signers === undefined ? {} : { signers }),
      ...(Array.isArray(n.policies) ? { policies: (n.policies as unknown[]).map(String) } : {}),
    };
  } catch {
    return {};
  }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

/** How the rule given in a policy call differs from the rule as the account stores it. */
function ruleDifferences(arg: ArgRule, live: RuleView): string[] {
  const out: string[] = [];
  if (arg.name !== undefined && arg.name !== live.name) {
    out.push(`it is named "${arg.name}" where the account names it "${live.name}"`);
  }
  if (arg.signers !== undefined) {
    const mine = arg.signers.map(signerId);
    const theirs = live.signers.map(signerId);
    if (!sameSet(mine, theirs)) {
      out.push(
        mine.length === theirs.length
          ? "it lists a different set of signers than the account has"
          : `it lists ${mine.length} signers where the account has ${theirs.length}`,
      );
    }
  }
  if (arg.policies !== undefined) {
    const mine = arg.policies.map((p) => p.toUpperCase());
    const theirs = live.policies.map((p) => p.address.toUpperCase());
    if (!sameSet(mine, theirs)) out.push("it lists different policies than the account has");
  }
  return out;
}

/**
 * Why the rule a policy setter call carries differs from the rule the account stores now (the
 * policy trusts the struct it is handed, so a struct drafted before the rule changed is checked
 * against a rule that no longer exists). Empty when it matches, and when the call is not one of the
 * setters this product reads, whether made directly or through the treasury's `execute`.
 */
export function setterRuleProblems(call: SetterCall, rules: readonly RuleView[]): string[] {
  const setter = policySetterOf(call);
  const given = setter ? setterArgs(setter.fn, setter.args)?.context_rule : undefined;
  if (!setter || !given) return [];
  const arg = readArgRule(given);
  if (arg.id === undefined) return ["the call carries no readable rule"];
  const live = rules.find((r) => r.id === arg.id);
  return live ? ruleDifferences(arg, live) : [`the account no longer has rule ${arg.id}`];
}

/** The calls `setterRuleProblems` reads: a context of an authorized invocation. */
export interface SetterCall {
  readonly contract: string;
  readonly function: string;
  readonly args: readonly xdr.ScVal[];
}

/** True when the call is a setter of a known policy, made directly or through the treasury's `execute`. */
export const callsPolicySetter = (call: SetterCall): boolean => policySetterOf(call) !== undefined;

function policySetterOf(call: SetterCall): { fn: string; args: readonly xdr.ScVal[] } | undefined {
  let setter: { fn: string; args: readonly xdr.ScVal[] } | undefined;
  if (call.function === "execute") {
    const [target, fn, inner] = [call.args[0], call.args[1], vecItems(call.args[2])];
    if (
      target &&
      fn?.type === "scvSymbol" &&
      inner &&
      isPolicySetter(addr(target), fn.value.toString(), inner)
    ) {
      setter = { fn: fn.value.toString(), args: inner };
    }
  } else if (isPolicySetter(call.contract, call.function, call.args)) {
    setter = { fn: call.function, args: call.args };
  }
  return setter;
}

/** True when the call is a setter of a policy contract this product knows, with the arguments that setter takes. */
export const isPolicySetter = (contract: string, fn: string, args: readonly xdr.ScVal[]): boolean =>
  KNOWN_POLICIES[contract] !== undefined && setterArgs(fn, args) !== undefined;

/**
 * `set_threshold`, `set_spending_limit` and `set_signer_weight` take the rule as an argument and
 * the policy trusts it: the name, the signer list and the signer count it checks a threshold
 * against are whatever the caller wrote. So the decode looks the rule up by its id in the live
 * rules, shows the account's own name, says where the argument differs, and refuses a threshold
 * above the rule's real signer count.
 */
export function describePolicyCall(env: CallEnv): void {
  const a = setterArgs(env.fn, env.args) ?? {};
  const policyName = KNOWN_POLICIES[env.contract] ?? "policy";
  env.into.named.push({ address: env.contract, role: "policy" });
  const arg = readArgRule(a.context_rule);
  const id = arg.id;
  const live = liveRule(id, env.dctx);
  const known = env.dctx.rules !== undefined;
  let target: string;
  if (live) target = `rule ${live.id} "${live.name}"`;
  else if (known) target = `rule ${id ?? "?"} (the account has no such rule)`;
  else {
    target = `rule ${id ?? "?"} (the call calls it "${arg.name ?? "?"}"; the treasury's own rules were not read here)`;
  }
  const account = addr(a.smart_account);
  const values: DecodedValue[] = [fullValue("policy", env.contract, policyName)];
  // What the call changes, as data, when it is made through the treasury's `execute` on the kind
  // of policy that has the setter and its arguments are of the declared shapes. The sentences
  // below are written from these same values.
  const kind = policyKindOf(env.contract);
  const ruleArg = env.viaExecute ? ruleArgumentOf(a.context_rule) : undefined;
  const accountArg = addressOf(a.smart_account);
  const strictThreshold = u32Of(a.threshold);
  const strictLimit = i128Of(a.spending_limit);
  const strictSigner = signerOf(a.signer);
  const strictWeight = u32Of(a.weight);
  if (ruleArg && accountArg !== undefined) {
    if (
      env.fn === "set_threshold" &&
      (kind === "threshold" || kind === "weighted") &&
      strictThreshold !== undefined
    ) {
      env.changes({
        kind: "set-threshold",
        policy: env.contract,
        threshold: strictThreshold,
        account: accountArg,
        rule: ruleArg,
      });
    } else if (env.fn === "set_spending_limit" && kind === "limit" && strictLimit !== undefined) {
      env.changes({
        kind: "set-limit",
        policy: env.contract,
        limit: strictLimit,
        account: accountArg,
        rule: ruleArg,
      });
    } else if (
      env.fn === "set_signer_weight" &&
      kind === "weighted" &&
      strictSigner !== undefined &&
      strictWeight !== undefined
    ) {
      env.changes({
        kind: "set-weight",
        policy: env.contract,
        signer: strictSigner,
        weight: strictWeight,
        account: accountArg,
        rule: ruleArg,
      });
    }
  }

  if (env.fn === "set_threshold") {
    const value =
      strictThreshold !== undefined
        ? String(strictThreshold)
        : a.threshold
          ? show(a.threshold)
          : "?";
    env.push(
      "governance",
      `Change the approvals needed by ${target} to ${value}.${env.under}`,
      values,
    );
    const threshold = strictThreshold ?? wholeNumber(a.threshold);
    if (live && threshold !== undefined) {
      const weighted = env.contract === TESTNET_CONTRACTS.weightedThresholdPolicy;
      const w = weightedRequirement(live);
      const limit = weighted ? w?.totalWeight : live.signers.length;
      if (limit !== undefined && threshold > limit) {
        env.warn(
          "critical",
          "threshold-above-signers",
          weighted
            ? `This would set a threshold above the rule's real total signer weight: ${target} has weights adding up to ${limit} and the call asks for ${threshold}, so the rule could never authorize anything again.`
            : `This would set a threshold above the rule's real signer count: ${target} has ${limit} signer${limit === 1 ? "" : "s"} and the call asks for ${threshold}, so the rule could never authorize anything again.`,
        );
        env.into.flaggedRules.add(live.id);
      }
      env.into.effects.push({
        kind: "set-threshold",
        ruleId: live.id,
        policy: env.contract,
        threshold,
      });
    }
  } else if (env.fn === "set_spending_limit") {
    const limit = strictLimit ?? amountOf(a.spending_limit);
    const token = live?.scope.kind === "call" ? live.scope.contract : undefined;
    env.push(
      "governance",
      `Change the spending limit of ${target} to ${limit === undefined ? "an unreadable amount" : tokenAmount(token, limit, env.units)} per period.${env.under}`,
      values,
    );
    if (
      live &&
      !live.policies.some((p) => p.address.toUpperCase() === env.contract.toUpperCase())
    ) {
      env.warn(
        "warning",
        "policy-not-on-rule",
        `${target} does not use the spending limit policy ${env.contract}, so this call changes a limit that rule does not have.`,
      );
    } else if (live && limit !== undefined) {
      env.into.effects.push({ kind: "set-limit", ruleId: live.id, policy: env.contract, limit });
    }
  } else {
    const signer = strictSigner ? readSignerRef(strictSigner) : readSignerScVal(a.signer);
    env.push(
      "governance",
      `Change the weight of ${signer.text} in ${target} to ${strictWeight !== undefined ? String(strictWeight) : a.weight ? show(a.weight) : "?"}.${env.under}`,
      [...values, signer.value],
    );
  }

  if (!known) {
    env.warn(
      "warning",
      "rule-argument-unchecked",
      `The rule this call carries (name, signers, policies) is written by whoever drafted it, and the policy trusts it. It was not compared with the account's real rule ${id ?? "?"} because the live rules were not read, so the name shown is not confirmed.`,
    );
  } else if (!live) {
    env.warn(
      "warning",
      "rule-argument-unknown",
      `The call names rule ${id ?? "?"}, which the account does not have. The policy would store a value for a rule that does not exist.`,
    );
  } else {
    const diffs = ruleDifferences(arg, live);
    if (diffs.length > 0) {
      env.warn(
        "critical",
        "policy-rule-differs",
        `The rule given in this call is not rule ${live.id} as the account stores it: ${diffs.join("; ")}. The policy trusts the rule it is given, so a made-up signer list can pass a threshold check the real rule would fail. This screen shows the account's own rule.`,
      );
    }
  }
  if (account !== env.account) {
    env.warn(
      "warning",
      "policy-call-other-account",
      `The call changes the policy's settings for ${account}, which is not this treasury (${env.account}).`,
    );
  }
}

// ---------------------------------------------------------------- what the changes do together

const rulesNow = (rules: readonly RuleView[]): Map<number, RuleView> =>
  new Map(rules.map((r) => [r.id, r]));

/** Why a rule could never authorize anything, or undefined when it can. Without a ledger, expiry is not judged. */
export function ruleUnusable(
  rule: RuleView,
  ledger: number | undefined,
  governing?: string,
): string | undefined {
  if (ledger !== undefined && rule.validUntil !== null && rule.validUntil < ledger) {
    return `it expired at ledger ${rule.validUntil}`;
  }
  // For a rule that governs `governing` (the account itself): a signer that is the account's own
  // address never authorizes the account's own functions, and a signer behind a verifier this
  // product has not reviewed cannot be shown to authorize anything. A rule with nothing else is
  // no way to change the treasury.
  if (governing !== undefined && rule.signers.length > 0) {
    const deadEnd = (s: SignerRef): boolean =>
      (s.kind === "delegated" && s.address === governing) ||
      (s.kind === "external" && knownVerifierWasm(s.verifier) === undefined);
    if (rule.signers.every(deadEnd)) {
      return rule.signers.every((s) => s.kind === "delegated")
        ? "its only signers are the treasury itself, which never authorizes the treasury's own functions"
        : "none of its signers can be shown to authorize anything: each is the treasury itself or sits behind a verifier this product has not reviewed";
    }
  }
  const thresholds = rule.policies.filter((p) => p.kind === "threshold");
  const weighted = weightedRequirement(rule);
  if (
    rule.signers.length === 0 &&
    (thresholds.length > 0 || weighted !== undefined || rule.policies.length === 0)
  ) {
    return "it would have no signers";
  }
  for (const p of thresholds) {
    if (p.threshold !== undefined && p.threshold > rule.signers.length) {
      return `it needs ${p.threshold} approvals but would have only ${rule.signers.length} signer${rule.signers.length === 1 ? "" : "s"}`;
    }
  }
  if (weighted && weighted.fewestSigners === null) {
    return `it needs a total weight of ${weighted.threshold} but its signers' weights add up to ${weighted.totalWeight}`;
  }
  return undefined;
}

/**
 * The number the account's signer registry gives a signer added to a rule: the number it already
 * has when another rule holds the same signer, else the next one after the highest any rule holds
 * (the registry counts up and never reuses a number). A signer removed earlier leaves a gap this
 * cannot see; a call naming the number then reads as "not found", which is the safe side.
 */
function registryIdFor(byId: ReadonlyMap<number, RuleView>, signer: SignerRef): number {
  let highest = -1;
  for (const r of byId.values()) {
    for (const [i, s] of r.signers.entries()) {
      const id = r.signerIds?.[i];
      if (id === undefined) continue;
      if (signerId(s) === signerId(signer)) return id;
      highest = Math.max(highest, id);
    }
  }
  return highest + 1;
}

/** Apply the changes a proposal makes to a copy of the live rules, in order. */
export function projectRules(rules: readonly RuleView[], effects: readonly Effect[]): RuleView[] {
  const byId = rulesNow(rules);
  for (const e of effects) {
    if (e.kind === "add-rule") {
      byId.set(e.rule.id, e.rule);
      continue;
    }
    if (e.kind === "remove-rule") {
      byId.delete(e.ruleId);
      continue;
    }
    const rule = byId.get(e.ruleId);
    if (!rule) continue;
    switch (e.kind) {
      case "set-expiry":
        byId.set(rule.id, { ...rule, validUntil: e.ledger });
        break;
      case "add-signer":
        if (!rule.signers.some((s) => signerId(s) === signerId(e.signer))) {
          byId.set(rule.id, {
            ...rule,
            signers: [...rule.signers, e.signer],
            ...(rule.signerIds
              ? { signerIds: [...rule.signerIds, registryIdFor(byId, e.signer)] }
              : {}),
          });
        }
        break;
      case "remove-signer": {
        const at = rule.signerIds?.indexOf(e.signerRegistryId) ?? -1;
        if (at < 0) break;
        byId.set(rule.id, {
          ...rule,
          signers: rule.signers.filter((_, i) => i !== at),
          ...(rule.signerIds ? { signerIds: rule.signerIds.filter((_, i) => i !== at) } : {}),
        });
        break;
      }
      case "remove-policy":
        byId.set(rule.id, {
          ...rule,
          policies: rule.policies.filter((p) => p.policyId !== e.policyId),
        });
        break;
      case "add-policy":
        byId.set(rule.id, {
          ...rule,
          policies: [
            ...rule.policies,
            {
              address: e.policy,
              kind: policyKind(TESTNET_POLICIES, e.policy),
              ...(e.threshold === undefined ? {} : { threshold: e.threshold }),
            },
          ],
        });
        break;
      case "set-limit":
        byId.set(rule.id, {
          ...rule,
          policies: rule.policies.map((p) =>
            p.address.toUpperCase() === e.policy.toUpperCase() ? { ...p, limit: e.limit } : p,
          ),
        });
        break;
      case "set-threshold":
        byId.set(rule.id, {
          ...rule,
          policies: rule.policies.map((p) =>
            p.address.toUpperCase() === e.policy.toUpperCase()
              ? { ...p, threshold: e.threshold }
              : p,
          ),
        });
        break;
    }
  }
  return [...byId.values()];
}

const nameOf = (r: RuleView): string =>
  r.id >= 0 ? `rule ${r.id} "${r.name}"` : `the new rule "${r.name}"`;

/** Linter warnings the approver is told about when a proposal adds or changes the rule they name. */
const SAID_AS_WARNING: ReadonlySet<string> = new Set([
  "unlimited-rule-can-approve",
  "payout-without-limit",
]);

/**
 * Findings of the rule linter that the decode does not repeat: the lockouts it already says in its
 * own words, and a payout threshold above governance's, which the planner states as its own
 * finding when someone chooses it and which lets no one past a limit.
 */
const LOCKOUT_CODES = new Set([
  "governance-weaker-than-payout",
  "no-governance",
  "governance-ended",
  "governance-expires",
  "governance-expiry-soon",
]);

/**
 * After every call of the proposal is read: say what the changes do together to the rules. A rule
 * that could no longer authorize anything, and above all the loss of the last rule that can change
 * the treasury itself, are critical. Without the live rules this cannot be judged and says so.
 */
export function finishGovernance(
  dctx: DecodeContext,
  into: Pieces,
  account: string,
  units: TokenUnits,
  batchContracts: readonly string[] = [],
): void {
  const warn = (severity: "critical" | "warning", code: string, message: string): void => {
    into.warnings.push({ severity, code, message });
  };
  if (into.effects.length === 0 && !into.uncheckedGovernance) return;
  if (dctx.rules === undefined) {
    if (into.uncheckedGovernance) {
      warn(
        "warning",
        "governance-unchecked",
        "The live rules of the treasury were not read, so whether this change could lock the treasury out (remove its last governance rule, or leave a rule that can never be satisfied) is not checked.",
      );
    }
    return;
  }
  const before = dctx.rules;
  const after = projectRules(before, into.effects);
  const afterById = rulesNow(after);
  const usable = (r: RuleView): boolean =>
    ruleUnusable(r, dctx.ledger, isGovernanceScope(r.scope, account) ? account : undefined) ===
    undefined;
  const govBefore = before.filter((r) => isGovernanceScope(r.scope, account) && usable(r));
  const govAfter = after.filter((r) => isGovernanceScope(r.scope, account) && usable(r));
  if (govBefore.length > 0 && govAfter.length === 0) {
    const causes = govBefore.map((r) => {
      const now = afterById.get(r.id);
      return now
        ? `${nameOf(r)}: ${ruleUnusable(now, dctx.ledger, account)}`
        : `${nameOf(r)}: it is removed`;
    });
    warn(
      "critical",
      "lockout",
      `LOCKOUT: after this proposal no rule could authorize calls to the treasury itself, so its signers, rules and policies could never be changed again. ${causes.join("; ")}. Add a replacement governance rule first, in an earlier proposal.`,
    );
  } else if (
    into.effects.some((e) => e.kind === "set-expiry" && e.ledger !== null) &&
    govBefore.some((r) => r.validUntil === null) &&
    govAfter.length > 0 &&
    govAfter.every((r) => r.validUntil !== null)
  ) {
    const last = Math.max(...govAfter.map((r) => r.validUntil as number));
    warn(
      "critical",
      "lockout",
      `LOCKOUT: after this proposal every rule that can change the treasury itself expires (the last at ledger ${last}), and from then on its signers, rules and policies could never be changed again unless another governance rule is added first.`,
    );
  }
  const amountText = (r: RuleView, amount: bigint): string =>
    tokenAmount(r.scope.kind === "call" ? r.scope.contract : undefined, amount, units);
  for (const f of [
    ...thresholdDrift(before, after),
    ...looseningFindings(before, after, amountText),
  ]) {
    warn(f.severity, f.code, f.message);
  }
  const defense = (rules: readonly RuleView[]) =>
    orderFindings(rules, {
      account,
      ...(dctx.ledger === undefined ? {} : { ledger: dctx.ledger }),
      ...(dctx.closeTime === undefined ? {} : { closeTime: dctx.closeTime }),
    }).filter((f) => f.severity === "error");
  const defended = new Set(defense(before).map((f) => `${f.code}:${f.ruleIds.join(",")}`));
  const said = new Set<string>();
  for (const f of defense(after)) {
    const key = `${f.code}:${f.ruleIds.join(",")}`;
    if (defended.has(key)) continue;
    said.add(key);
    warn("critical", f.code, f.message);
  }
  // The rule linter the proposer's own planner refuses with: a proposal made by another client
  // meets it here, so a rule that lets one signer pay past the spending limit is read as critical
  // even though the proposer's tool never refused it. Only what this change introduces is said, and
  // the lockout findings above are not said twice.
  const lint = (rules: readonly RuleView[]) =>
    lintRules(rules, {
      account,
      batchContracts,
      ...(dctx.ledger === undefined ? {} : { ledger: dctx.ledger }),
      ...(dctx.closeTime === undefined ? {} : { closeTime: dctx.closeTime }),
    }).filter(
      (f) =>
        (f.severity === "error" && !LOCKOUT_CODES.has(f.code)) ||
        (f.severity === "warning" && SAID_AS_WARNING.has(f.code)),
    );
  const linted = new Set(lint(before).map((f) => `${f.code}:${f.ruleIds.join(",")}`));
  for (const f of lint(after)) {
    const key = `${f.code}:${f.ruleIds.join(",")}`;
    const alreadySaid = into.warnings.some((w) => w.code === f.code);
    if (!linted.has(key) && !said.has(key) && !alreadySaid) {
      warn(f.severity === "error" ? "critical" : "warning", f.code, f.message);
    }
  }
  for (const b of before) {
    const now = afterById.get(b.id);
    if (!now || !usable(b) || usable(now) || into.flaggedRules.has(b.id)) continue;
    if (govBefore.some((g) => g.id === b.id) && govAfter.length === 0) continue;
    warn(
      "critical",
      "rule-unreachable",
      `${nameOf(b)} would stop working: ${ruleUnusable(now, dctx.ledger)}. No set of its signers could authorize anything under it.`,
    );
  }
}

/**
 * The rules a proposal is approved under, checked for signers decided by unreviewed code. A
 * warning, because the rule already exists; it is critical when governance adds such a signer.
 */
export function warnRuleSigners(rules: readonly RuleView[], into: Pieces): void {
  for (const rule of rules) {
    for (const s of rule.signers) {
      const concern = signerConcern(s);
      if (!concern) continue;
      if (s.kind === "external") into.named.push({ address: s.verifier, role: "verifier" });
      into.warnings.push({
        severity: "warning",
        code:
          concern.code === "unknown-verifier" ? "rule-unknown-verifier" : "rule-contract-delegate",
        message: `${nameOf(rule)} has the signer ${readSignerRef(s).text}, but ${concern.why}`,
      });
    }
  }
}
