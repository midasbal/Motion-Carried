import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { type PolicyInstall, spendingLimitParams, thresholdParams } from "./deploy.js";
import { errorsOf, type Finding, lintRules } from "./linter.js";
import type { PolicyDirectory, PolicyView, RuleView, Scope } from "./rules.js";
import { type SignerRef, signerId } from "./signers.js";

/** The policy contracts shared on testnet. */
export const TESTNET_POLICIES: PolicyDirectory = {
  threshold: TESTNET_CONTRACTS.thresholdPolicy,
  weightedThreshold: TESTNET_CONTRACTS.weightedThresholdPolicy,
  spendingLimit: TESTNET_CONTRACTS.spendingLimitPolicy,
};

/** One day of ledgers (about five seconds each). */
export const LEDGERS_PER_DAY = 17_280;

export interface TokenPayout {
  /** The token's contract address. */
  readonly contract: string;
  /** Short name used in the rule name, for example "XLM". */
  readonly label: string;
  /** Spending cap per period in the token's base units. `null` leaves the rule without a limit (a warning). */
  readonly limit: bigint | null;
  /** Window of the limit in ledgers. Default one day. */
  readonly periodLedgers?: number;
  /** Approvals needed for payouts of this token. Defaults to the template's payout threshold. */
  readonly threshold?: number;
}

export interface TemplateParams {
  /** Everyone who can sign for the team. */
  readonly signers: readonly SignerRef[];
  readonly governanceThreshold?: number;
  readonly payoutThreshold?: number;
  readonly batchThreshold?: number;
  /** Subsets of `signers`; each defaults to the whole team. */
  readonly governanceSigners?: readonly SignerRef[];
  readonly payoutSigners?: readonly SignerRef[];
  readonly batchSigners?: readonly SignerRef[];
  readonly tokens: readonly TokenPayout[];
  /** The batch payout contract. Omit to have no batch rule. */
  readonly batchContract?: string;
  readonly policies?: PolicyDirectory;
}

export type PolicySpec =
  | { readonly kind: "threshold"; readonly threshold: number }
  | { readonly kind: "spending-limit"; readonly limit: bigint; readonly periodLedgers: number };

/** A rule to create. */
export interface RuleSpec {
  readonly role: "governance" | "payout" | "batch";
  readonly name: string;
  readonly scope: Scope;
  readonly signers: readonly SignerRef[];
  readonly policies: readonly PolicySpec[];
}

export class TemplateRefused extends Error {
  readonly findings: readonly Finding[];
  constructor(findings: readonly Finding[]) {
    super(`This treasury setup is refused:\n${findings.map((f) => `- ${f.message}`).join("\n")}`);
    this.name = "TemplateRefused";
    this.findings = findings;
  }
}

/**
 * The thresholds the product proposes for a team of N signers. From four signers on, both hold:
 * changing the treasury needs more approvals than a payout, and one lost key stops neither.
 *
 * - Payouts, N of 4 or more: half the team, rounded up.
 * - Governance (rules, signers, upgrades): one more than payouts.
 *
 * N: payout / governance. 4: 2/3, 5: 3/4, 6: 3/4, 7: 4/5.
 * With three signers no pair of thresholds has both properties: the default keeps governance
 * stricter (2/3), so one lost key freezes rule changes while payouts go on. With one or two the
 * two are equal (1/1, 2/2) and the spending limit only advises. Callers can set either threshold.
 */
export function defaultThresholds(signerCount: number): { payout: number; governance: number } {
  const payout = signerCount >= 4 ? Math.ceil(signerCount / 2) : Math.floor(signerCount / 2) + 1;
  return { payout: Math.min(payout, signerCount), governance: Math.min(payout + 1, signerCount) };
}

/**
 * What a team of three is told when its treasury is created: what the thresholds chosen give up,
 * and how a fourth key, kept offline, gives up neither. `addNow` and `addLater` are the commands.
 */
export function threeSignerNote(
  payout: number,
  governance: number,
  addNow: string,
  addLater: string,
): string {
  const planned =
    governance <= payout
      ? `As planned it needs no more than a payment, so those who can pay can also change who signs and what the limits are.`
      : governance >= 3
        ? `As planned it needs all 3: if one key is lost, payments go on and nothing about the treasury can be changed again.`
        : `As planned one key alone can pay.`;
  return `With three signers, changing the treasury can need more approvals than a payment or can survive a lost key, not both. ${planned} A fourth signer, a backup key kept offline, gives both (payments need 2 of 4, changes need 3 of 4). ${addNow} For a treasury that already exists: ${addLater}`;
}

/** Stand-in for the account address while linting a template before the account exists. */
export const THIS_ACCOUNT = "(this account)";

const ids = (list: readonly SignerRef[]): Set<string> => new Set(list.map(signerId));

/** The rules the template creates, for a deployed account. Does not include any Default rule. */
export function templateRules(params: TemplateParams, account: string): RuleSpec[] {
  const team = params.signers;
  const defaults = defaultThresholds(team.length);
  const governanceThreshold = params.governanceThreshold ?? defaults.governance;
  const payoutThreshold = params.payoutThreshold ?? defaults.payout;
  const teamIds = ids(team);
  for (const [what, list] of [
    ["governance", params.governanceSigners],
    ["payout", params.payoutSigners],
    ["batch", params.batchSigners],
  ] as const) {
    for (const s of list ?? []) {
      if (!teamIds.has(signerId(s))) {
        throw new Error(`A ${what} signer is not part of the team signer list`);
      }
    }
  }
  const rules: RuleSpec[] = [
    {
      role: "governance",
      name: "governance",
      scope: { kind: "call", contract: account },
      signers: params.governanceSigners ?? team,
      policies: [{ kind: "threshold", threshold: governanceThreshold }],
    },
  ];
  for (const t of params.tokens) {
    rules.push({
      role: "payout",
      name: `payout ${t.label}`,
      scope: { kind: "call", contract: t.contract },
      signers: params.payoutSigners ?? team,
      policies: [
        { kind: "threshold", threshold: t.threshold ?? payoutThreshold },
        ...(t.limit === null
          ? []
          : [
              {
                kind: "spending-limit" as const,
                limit: t.limit,
                periodLedgers: t.periodLedgers ?? LEDGERS_PER_DAY,
              },
            ]),
      ],
    });
  }
  if (params.batchContract) {
    rules.push({
      role: "batch",
      name: "batch",
      scope: { kind: "call", contract: params.batchContract },
      signers: params.batchSigners ?? params.payoutSigners ?? team,
      policies: [{ kind: "threshold", threshold: params.batchThreshold ?? payoutThreshold }],
    });
  }
  return rules;
}

/** A rule spec as the linter and the chain reader see a rule. */
export function specView(spec: RuleSpec, id: number, directory: PolicyDirectory): RuleView {
  const policies: PolicyView[] = spec.policies.map((p) =>
    p.kind === "threshold"
      ? { address: directory.threshold, kind: "threshold", threshold: p.threshold }
      : {
          address: directory.spendingLimit,
          kind: "spending-limit",
          limit: p.limit,
          periodLedgers: p.periodLedgers,
        },
  );
  return {
    id,
    name: spec.name,
    scope: spec.scope,
    validUntil: null,
    signers: spec.signers,
    policies,
  };
}

/** Install parameters for a rule's policies. */
export function policyInstalls(spec: RuleSpec, directory: PolicyDirectory): PolicyInstall[] {
  return spec.policies.map((p) =>
    p.kind === "threshold"
      ? { policy: directory.threshold, params: thresholdParams(p.threshold) }
      : { policy: directory.spendingLimit, params: spendingLimitParams(p.limit, p.periodLedgers) },
  );
}

/** Shapes of a template that cannot work, found without reading any rule: repeats of a token, a name or a signer. */
function structuralFindings(params: TemplateParams, specs: readonly RuleSpec[]): Finding[] {
  const out: Finding[] = [];
  const refuse = (code: string, message: string): void => {
    out.push({ code, severity: "error", ruleIds: [], message });
  };
  const tokens = new Set<string>();
  for (const t of params.tokens) {
    const key = t.contract.toUpperCase();
    if (tokens.has(key)) {
      refuse(
        "duplicate-token",
        `The token ${t.label} (${t.contract.slice(0, 8)}...) is listed twice. Each token gets one payout rule with one limit; two would let signers use both limits.`,
      );
    }
    tokens.add(key);
  }
  const names = new Set<string>();
  for (const s of specs) {
    if (names.has(s.name)) {
      refuse(
        "duplicate-rule-name",
        `Two rules would be named "${s.name}". Give each token its own label.`,
      );
    }
    names.add(s.name);
  }
  const team = new Set<string>();
  for (const s of params.signers) {
    const id = signerId(s);
    if (team.has(id)) refuse("duplicate-signer", "A signer is listed twice in the team.");
    team.add(id);
  }
  return out;
}

/** The largest count the threshold policy stores (a u32). */
const MAX_THRESHOLD = 4_294_967_295;

/**
 * Thresholds that cannot be installed: not a whole number, below one, or beyond what the policy
 * stores. They would fail after the account is deployed and leave it with only its bootstrap rule,
 * so they refuse before anything is sent. (A threshold above the signer count is the linter's job.)
 */
function thresholdFindings(params: TemplateParams): Finding[] {
  const out: Finding[] = [];
  const check = (what: string, value: unknown): void => {
    if (value === undefined) return;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > MAX_THRESHOLD
    ) {
      out.push({
        code: "invalid-threshold",
        severity: "error",
        ruleIds: [],
        message: `The ${what} threshold ${String(value)} is not a whole number of approvals from 1 up. The account would refuse it after it was deployed.`,
      });
    }
  };
  check("governance", params.governanceThreshold);
  check("payout", params.payoutThreshold);
  check("batch", params.batchThreshold);
  for (const t of params.tokens) check(`${t.label} payout`, t.threshold);
  return out;
}

/** Lint a template before anything is deployed. Warnings are returned, errors refuse. */
export function checkTemplate(params: TemplateParams): Finding[] {
  if (params.signers.length === 0)
    throw new TemplateRefused([
      {
        code: "no-signers",
        severity: "error",
        ruleIds: [],
        message: "A treasury needs at least one signer.",
      },
    ]);
  const directory = params.policies ?? TESTNET_POLICIES;
  const specs = templateRules(params, THIS_ACCOUNT);
  const structural = [...structuralFindings(params, specs), ...thresholdFindings(params)];
  if (structural.length > 0) throw new TemplateRefused(structural);
  const findings = lintRules(
    specs.map((s, i) => specView(s, i + 1, directory)),
    {
      account: THIS_ACCOUNT,
      batchContracts: params.batchContract ? [params.batchContract] : [],
    },
  );
  const errors = errorsOf(findings);
  if (errors.length > 0) throw new TemplateRefused(errors);
  return findings;
}

/**
 * The rule the constructor creates as rule 0 while the account is being set up. It
 * has the governance signers and the governance threshold, so during setup it is no
 * weaker than the final governance rule, and it is removed at the end. In a handover it is held
 * by the creator alone and only the team's governance can remove it.
 */
export function bootstrapRule(
  params: TemplateParams,
  /**
   * A handover: the rule is held by these signers (the creator alone) under this threshold
   * instead of the governance signers, until the team removes it.
   */
  override?: { readonly signers: readonly SignerRef[]; readonly threshold: number },
): {
  signers: readonly SignerRef[];
  threshold: number;
  policies: PolicyInstall[];
} {
  const defaults = defaultThresholds(params.signers.length);
  const policies = params.policies ?? TESTNET_POLICIES;
  const threshold = override?.threshold ?? params.governanceThreshold ?? defaults.governance;
  return {
    signers: override?.signers ?? params.governanceSigners ?? params.signers,
    threshold,
    policies: [{ policy: policies.threshold, params: thresholdParams(threshold) }],
  };
}
