// The plan for creating a smart treasury, built and checked before anything is deployed: who the
// signers are, what every rule says, who on this machine can sign the setup, what it will cost,
// and what each step leaves behind. Pure: it reads nothing and sends nothing. The command line
// shows this plan, asks for a typed confirmation of it, and only then runs it.

import type { Keypair } from "@stellar/stellar-sdk";
import { utf8 } from "../bytes.js";
import { INCLUSION_FEE_FLOOR_STROOPS } from "../chain.js";
import type { ClassicMemberPlan } from "../classic/carryover.js";
import { DEFAULT_BASE_RESERVE_STROOPS } from "../classic/reserve.js";
import { classicSpendable, type SpendableRecord } from "../classic/spendable.js";
import { approxTime } from "../format.js";
import type { GovernFinding } from "../govern/types.js";
import { planToken } from "../plan-token.js";
import { RENT_FEE_MARGIN_PERCENT } from "../rent/price.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { signDelegated, signDelegatedAsClassic, signEd25519 } from "./approvals.js";
import { sha256 } from "./digest.js";
import { RESOURCE_FEE_MARGIN_PERCENT } from "./execute.js";
import { formatUnits } from "./headroom.js";
import { MAX_RULE_NAME_BYTES } from "./linter.js";
import { addressesBehind, peopleBehind, peopleText } from "./one-person.js";
import { isProductContract, productContracts } from "./policy-reach.js";
import type { SmartProposal } from "./proposal.js";
import type { Approver, SetupParams, SetupResult } from "./setup.js";
import { passkeyCheckLines } from "./signer-label.js";
import { ed25519Signer, type SignerRef, signerId } from "./signers.js";
import {
  checkTemplate,
  defaultThresholds,
  type RuleSpec,
  type TemplateParams,
  THIS_ACCOUNT,
  type TokenPayout,
  templateRules,
  threeSignerNote,
} from "./template.js";

/** One day, one week, in ledgers. A ledger closes about every five seconds. */
export const PERIOD_DAY_LEDGERS = 17_280;
export const PERIOD_WEEK_LEDGERS = 120_960;
const SECONDS_PER_LEDGER = 5;

/** Stands in for the batch contract's address while the plan is made, when one will be deployed first. */
export const NEW_BATCH_CONTRACT = "(a new batch contract)";

export class CreateRefused extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(
      problems.length === 1
        ? (problems[0] as string)
        : `This treasury cannot be created as asked:\n${problems.map((p) => `- ${p}`).join("\n")}`,
    );
    this.name = "CreateRefused";
    this.problems = problems;
  }
}

/** One signer of the new treasury, as the person named it. */
export interface PlanSigner {
  readonly ref: SignerRef;
  /** What the person called it: a key name, or the whole address. */
  readonly label: string;
  /** The G address behind an Ed25519 or Delegated signer. */
  readonly address?: string;
  /** Set when the signer is a key in the keystore on this machine. */
  readonly keyName?: string;
  /** Set when the signer is a passkey that this browser holds, so the page can ask for its approvals. */
  readonly here?: true;
  /** Set when the signer is a classic multisig account used as one Delegated signer. */
  readonly classic?: ClassicMemberPlan;
}

export interface PlanToken extends TokenPayout {
  readonly decimals: number;
  /** The label is the token's own name for itself (not a Stellar Asset Contract's asset code): nothing verifies it. */
  readonly ownName?: true;
}

export type BatchChoice =
  | { readonly kind: "existing"; readonly contract: string }
  /** The stateless batch contract is deployed from its pinned code first, for this treasury. */
  | { readonly kind: "deploy" };

export interface CreateInput {
  /** A label that stays on this machine. */
  readonly name?: string;
  readonly network: string;
  readonly signers: readonly PlanSigner[];
  readonly governanceThreshold?: number;
  readonly payoutThreshold?: number;
  readonly tokens: readonly PlanToken[];
  readonly batch?: BatchChoice;
  /** The funded account that pays every fee and rent. It need not be a signer. */
  readonly deployer: {
    readonly address: string;
    readonly keyName?: string;
    /** A key made in a page for this one creation and thrown away: never one of the team's signers, never saved. In handover mode it alone holds the setup rule 0 until the team removes it. */
    readonly disposable?: true;
  };
  /**
   * Days from creation the treasury's own entries are extended to as the last step. A new account's
   * instance lives 7 days and its stored data 30, so without it a treasury can lapse within a week.
   * Absent means no extension step.
   */
  readonly extendDays?: number;
  /**
   * Keystore keys whose own accounts sign nested approvals: for a Delegated signer that is a
   * plain G key, or a key of a classic multisig that is a signer.
   */
  readonly memberKeys?: readonly { readonly name: string; readonly address: string }[];
}

export type CreateMode = "full" | "handover";

export interface PlannedStep {
  readonly id: "deploy-batch" | "deploy" | "add-rule" | "prove" | "remove-rule-0" | "extend";
  readonly text: string;
}

export interface CreatePlan {
  readonly input: CreateInput;
  /** The template, with the batch contract left as `NEW_BATCH_CONTRACT` when one is deployed first. */
  readonly template: TemplateParams;
  readonly rules: readonly RuleSpec[];
  readonly governanceThreshold: number;
  readonly payoutThreshold: number;
  readonly mode: CreateMode;
  readonly modeReason: string;
  /** The governance signers this machine will sign for, in order, enough to meet the threshold (full mode). */
  readonly signing: readonly PlanSigner[];
  readonly findings: readonly GovernFinding[];
  readonly critical: boolean;
  readonly steps: readonly PlannedStep[];
  /** What the plan text says, without costs: the short code a person types to confirm it. */
  readonly token: string;
}

// ------------------------------------------------------------------------------------ who signs

/** The weight of the keys among `keys` on a classic member, the account's own key counting at its master weight. */
export function memberWeight(member: ClassicMemberPlan, keys: readonly string[]): number {
  const have = new Set(keys);
  let sum = 0;
  let masterSeen = false;
  for (const s of member.signers) {
    if (s.key === member.address) masterSeen = true;
    if (have.has(s.key)) sum += s.weight;
  }
  if (!masterSeen && have.has(member.address)) sum += member.masterWeight;
  return sum;
}

/**
 * The keys among `keys` that sign for a classic member, the fewest in the order given that reach
 * the threshold the host applies; empty when they cannot reach it.
 */
export function memberKeysToSign(member: ClassicMemberPlan, keys: readonly string[]): string[] {
  const usable = keys.filter(
    (k) => member.signers.some((s) => s.key === k && s.weight > 0) || k === member.address,
  );
  const chosen: string[] = [];
  for (const k of usable) {
    chosen.push(k);
    if (memberWeight(member, chosen) >= member.appliedThreshold) return chosen;
  }
  return [];
}

/** True when this machine can sign for the signer with the keys (or, in a browser, the passkeys) it holds. */
export function canSignFor(s: PlanSigner, memberAddresses: readonly string[]): boolean {
  if (s.ref.kind === "external") return s.keyName !== undefined || s.here === true;
  if (s.classic) return memberKeysToSign(s.classic, memberAddresses).length > 0;
  return s.address !== undefined && memberAddresses.includes(s.address);
}

/** Whether this machine can carry the setup to its end, and which signers it will sign for. */
export function decideMode(
  signers: readonly PlanSigner[],
  governanceThreshold: number,
  memberAddresses: readonly string[],
): { mode: CreateMode; signing: PlanSigner[]; reason: string } {
  const able = signers.filter((s) => canSignFor(s, memberAddresses));
  if (able.length >= governanceThreshold) {
    const signing = able.slice(0, governanceThreshold);
    return {
      mode: "full",
      signing,
      reason: `The keys on this machine can sign for ${able.length} of the ${signers.length} signers and governance needs ${governanceThreshold}, so every setup step runs here, rule 0 is removed at the end, and the treasury is finished`,
    };
  }
  return {
    mode: "handover",
    signing: [],
    reason: `The keys on this machine can sign for ${able.length} of the ${signers.length} signers and governance needs ${governanceThreshold}, so this machine cannot finish the setup alone`,
  };
}

/** The G addresses that can approve for a signer: a classic member's keys, or the key or account itself. */
function slotAddresses(s: PlanSigner): string[] {
  if (!s.classic) return addressesBehind(s.ref);
  const keys = s.classic.signers.filter((k) => k.weight > 0).map((k) => k.key);
  return s.classic.masterWeight > 0 ? [...keys, s.classic.address] : keys;
}

/**
 * Slots that one person holds. Where one person could meet a threshold that names several approvals
 * the plan is refused; where they only make a threshold easier than it reads, it is a warning.
 */
function sharedSlotProblems(
  input: CreateInput,
  thresholds: readonly number[],
): { refusals: string[]; findings: GovernFinding[] } {
  const slots = input.signers.map((s) => ({ label: s.label, addresses: slotAddresses(s) }));
  const refusals: string[] = [];
  const findings: GovernFinding[] = [];
  for (const t of [...new Set(thresholds)].sort((a, b) => b - a)) {
    const check = peopleBehind(slots, t);
    if (check.shared.length === 0 || check.fewestPeople >= t) continue;
    if (check.alone) refusals.push(peopleText(check, t));
    else {
      findings.push({
        code: "signers-share-address",
        severity: "warning",
        message: peopleText(check, t),
      });
    }
  }
  return { refusals, findings };
}

// ------------------------------------------------------------------------------------ the plan

const periodText = (ledgers: number): string => {
  if (ledgers === PERIOD_DAY_LEDGERS) return "a day (17,280 ledgers)";
  if (ledgers === PERIOD_WEEK_LEDGERS) return "a week (120,960 ledgers)";
  return `${ledgers.toLocaleString("en-US")} ledgers (${approxTime(ledgers * SECONDS_PER_LEDGER)})`;
};

const wholeThreshold = (value: number | undefined): boolean =>
  value === undefined || (Number.isInteger(value) && value >= 1);

/** The problems of the inputs themselves, before the template is looked at. */
function inputProblems(input: CreateInput): string[] {
  const out: string[] = [];
  if (input.signers.length === 0) out.push("A treasury needs at least one signer.");
  const seen = new Map<string, string>();
  for (const s of input.signers) {
    const id = signerId(s.ref);
    const earlier = seen.get(id);
    if (earlier !== undefined) {
      out.push(
        earlier === s.label
          ? `The signer ${s.label} is listed twice.`
          : `The signers ${earlier} and ${s.label} are the same key.`,
      );
    }
    seen.set(id, s.label);
  }
  const n = input.signers.length;
  for (const [what, value] of [
    ["governance", input.governanceThreshold],
    ["payout", input.payoutThreshold],
  ] as const) {
    if (!wholeThreshold(value)) {
      out.push(
        `The ${what} threshold ${String(value)} is not a whole number of approvals from 1 up.`,
      );
    } else if (value !== undefined && n > 0 && value > n) {
      out.push(
        `The ${what} threshold is ${value} but there ${n === 1 ? "is 1 signer" : `are ${n} signers`}: no set of signers could ever reach it, so the treasury would be locked from the start.`,
      );
    }
  }
  if (
    input.extendDays !== undefined &&
    !(Number.isFinite(input.extendDays) && input.extendDays > 0)
  ) {
    out.push("The rent horizon must be a number of days above zero.");
  }
  if (input.tokens.length === 0)
    out.push("Give at least one token to pay out (the default is XLM).");
  for (const t of input.tokens) {
    if (t.label.trim() === "" || !/^[\x21-\x7e]+$/.test(t.label)) {
      out.push(
        `The token label "${t.label}" must be plain letters, digits or punctuation, no spaces.`,
      );
    } else if (new TextEncoder().encode(`payout ${t.label}`).length > MAX_RULE_NAME_BYTES) {
      out.push(
        `The token label "${t.label}" is too long: the rule is named "payout ${t.label}" and a rule name holds at most ${MAX_RULE_NAME_BYTES} bytes.`,
      );
    }
    if (isProductContract(t.contract, productContracts())) {
      out.push(
        `The ${t.label} token ${t.contract} is a policy or verifier contract, not a token: a payout rule scoped on it could change the treasury's thresholds and limits.`,
      );
    } else if (input.batch?.kind === "existing" && input.batch.contract === t.contract) {
      out.push(`The ${t.label} token ${t.contract} is the batch payout contract, not a token.`);
    }
    if (t.limit !== null && t.limit <= 0n) {
      out.push(`The ${t.label} limit must be more than zero (or leave the limit out on purpose).`);
    }
    if (
      t.periodLedgers !== undefined &&
      (!Number.isInteger(t.periodLedgers) || t.periodLedgers < 1 || t.periodLedgers > 4_294_967_295)
    ) {
      out.push(`The ${t.label} period must be a whole number of ledgers from 1 up.`);
    }
  }
  return out;
}

/**
 * Build and check the plan. Refuses (CreateRefused, or TemplateRefused from the linter) when the
 * inputs cannot make a working treasury: thresholds above the signers, repeats, a bad limit,
 * a rule name the account would refuse. Nothing is read or sent.
 */
export function buildCreatePlan(input: CreateInput): CreatePlan {
  const problems = inputProblems(input);
  if (problems.length > 0) throw new CreateRefused(problems);
  const n = input.signers.length;
  const defaults = defaultThresholds(n);
  const governanceThreshold = input.governanceThreshold ?? defaults.governance;
  const payoutThreshold = input.payoutThreshold ?? defaults.payout;
  const batchContract =
    input.batch?.kind === "existing"
      ? input.batch.contract
      : input.batch?.kind === "deploy"
        ? NEW_BATCH_CONTRACT
        : undefined;
  const template: TemplateParams = {
    signers: input.signers.map((s) => s.ref),
    governanceThreshold,
    payoutThreshold,
    tokens: input.tokens.map(({ contract, label, limit, periodLedgers, threshold }) => ({
      contract,
      label,
      limit,
      periodLedgers: periodLedgers ?? PERIOD_DAY_LEDGERS,
      ...(threshold !== undefined ? { threshold } : {}),
    })),
    ...(batchContract ? { batchContract } : {}),
  };
  const lint = checkTemplate(template);
  const rules = templateRules(template, THIS_ACCOUNT);
  const people = sharedSlotProblems(input, [
    governanceThreshold,
    payoutThreshold,
    ...input.tokens.flatMap((t) => (t.threshold === undefined ? [] : [t.threshold])),
  ]);
  if (people.refusals.length > 0) throw new CreateRefused(people.refusals);
  const decision = decideMode(
    input.signers,
    governanceThreshold,
    (input.memberKeys ?? []).map((k) => k.address),
  );

  const findings: GovernFinding[] = lint.map((f) => ({
    code: f.code,
    severity: f.severity === "error" ? "critical" : f.severity,
    message: f.message,
  }));
  for (const s of input.signers) {
    if (s.classic) findings.push(...s.classic.findings);
  }
  findings.push(...people.findings);
  if (n === 3) {
    findings.push({
      code: "three-signers",
      severity: "warning",
      message: threeSignerNote(
        payoutThreshold,
        governanceThreshold,
        input.deployer.disposable === true
          ? "Register one more passkey on another device or browser (the Passkey page), add its signer line here as a fourth signer and leave the approval fields empty, so the defaults for four signers apply."
          : "Make one with `carried key new backup`, add `--signer backup` to this command and leave out the threshold flags.",
        input.deployer.disposable === true
          ? "propose adding it as a signer on the treasury's Govern page."
          : "`carried govern add-signer TREASURY --signer backup --key NAME`.",
      ),
    });
  }
  if (decision.mode === "handover") {
    findings.push({
      code: "handover",
      severity: "warning",
      message:
        "This machine cannot finish the setup alone, so the treasury is created in HANDOVER mode: the creator's key alone holds the bootstrap rule 0 until the team's governance removes it. The treasury is NOT safe to fund until then.",
    });
  }

  const steps: PlannedStep[] = [];
  if (input.batch?.kind === "deploy") {
    steps.push({
      id: "deploy-batch",
      text: "deploy the batch payout contract (stateless, from its pinned code)",
    });
  }
  steps.push({
    id: "deploy",
    text:
      decision.mode === "full"
        ? "deploy the account with a bootstrap rule 0 held by the governance signers"
        : "deploy the account with a bootstrap rule 0 held by the creator's key alone",
  });
  for (const r of rules) steps.push({ id: "add-rule", text: `add the rule "${r.name}"` });
  if (decision.mode === "full") {
    steps.push({ id: "prove", text: "prove the governance rule with a real call" });
    steps.push({
      id: "remove-rule-0",
      text: "remove the bootstrap rule 0 under the governance rule",
    });
  }

  if (input.extendDays !== undefined) {
    steps.push({
      id: "extend",
      text: `extend the rent of the treasury's own entries (the account${input.batch?.kind === "deploy" ? ", the new batch contract" : ""}, its rules and their policy settings) to ${input.extendDays} days; the shared policy, verifier and token contracts are not paid for`,
    });
  }

  const plan: Omit<CreatePlan, "token"> = {
    input,
    template,
    rules,
    governanceThreshold,
    payoutThreshold,
    mode: decision.mode,
    modeReason: decision.reason,
    signing: decision.signing,
    findings,
    critical: findings.some((f) => f.severity === "critical"),
    steps,
  };
  return { ...plan, token: planToken(planBody(plan), 8) };
}

// ---------------------------------------------------------------------------------- the text

const signerKind = (s: PlanSigner): string => {
  if (s.classic) return "classic multisig, one signer";
  if (s.ref.kind === "delegated") return "delegated account";
  if (s.ref.verifier === TESTNET_CONTRACTS.webauthnVerifier) {
    return s.here ? "passkey, held in this browser" : "passkey, approves on the web app";
  }
  return s.keyName ? `Ed25519 key, in the keystore as ${s.keyName}` : "Ed25519 key";
};

export function signerLine(s: PlanSigner): string {
  const where = s.address && s.address !== s.label ? `${s.label}  ${s.address}` : s.label;
  const lines = [`  ${where}  (${signerKind(s)})`];
  if (s.classic) for (const l of s.classic.lines) lines.push(`      ${l}`);
  return lines.join("\n");
}

export function ruleLines(plan: Omit<CreatePlan, "token">): string[] {
  const out: string[] = [];
  const labels = plan.input.signers.map((s) => s.label).join(", ");
  const tokens = new Map(plan.input.tokens.map((t) => [t.contract, t]));
  for (const r of plan.rules) {
    const threshold = r.policies.find((p) => p.kind === "threshold");
    const limit = r.policies.find((p) => p.kind === "spending-limit");
    const scope =
      r.scope.kind === "call" && r.scope.contract === THIS_ACCOUNT
        ? "calls on this treasury itself (signers, rules, upgrades)"
        : r.scope.kind === "call"
          ? `calls to ${r.scope.contract}`
          : r.scope.kind;
    out.push(`  ${r.name}: ${scope}`);
    const named = r.scope.kind === "call" ? tokens.get(r.scope.contract) : undefined;
    if (named?.ownName) {
      out.push(
        `      "${named.label}" is the token's own name for itself and is unverified; the contract above is what identifies the token`,
      );
    }
    out.push(
      `      ${threshold?.kind === "threshold" ? `${threshold.threshold} of ${r.signers.length}` : "no threshold"} signers must approve: ${labels}`,
    );
    if (limit?.kind === "spending-limit") {
      const t = r.scope.kind === "call" ? tokens.get(r.scope.contract) : undefined;
      out.push(
        `      spending limit ${formatUnits(limit.limit, { symbol: t?.label ?? "", decimals: t?.decimals ?? 7 }).trim()} per ${periodText(limit.periodLedgers)}`,
      );
    } else if (r.role === "payout") {
      out.push("      NO spending limit: any approved payout of any size can run");
    }
  }
  return out;
}

/** The plan in plain words, without costs and findings: exactly what the typed code is the hash of. */
export function planBody(plan: Omit<CreatePlan, "token">): string {
  const i = plan.input;
  const lines = [
    `New smart treasury${i.name ? ` "${i.name}"` : ""} on ${i.network}. Nothing has been created yet.`,
    "",
    i.deployer.disposable
      ? plan.mode === "full"
        ? `Created and paid for by ${i.deployer.address}, a key made in this page for this creation only: it pays every fee and rent, is never a signer, is kept in memory and not saved, and is gone when the page closes.`
        : `Created and paid for by ${i.deployer.address}, a key made in this page for this creation only: it pays every fee and rent and is not one of your team's signers, but until your governance signers remove the setup rule 0 it alone holds that rule; it is kept in memory and not saved, and is gone when the page closes.`
      : `Created and paid for by ${i.deployer.keyName ? `${i.deployer.keyName}  ` : ""}${i.deployer.address} (it pays every fee and rent and need not be a signer).`,
    "",
    `Signers (${i.signers.length}):`,
    ...i.signers.map(signerLine),
    "",
    "Rules:",
    ...ruleLines(plan),
  ];
  if (i.batch?.kind === "existing") lines.push(`  batch contract in use: ${i.batch.contract}`);
  if (i.batch?.kind === "deploy") {
    lines.push("  batch contract: a new one is deployed first, from the pinned batch code");
  }
  lines.push(
    "",
    plan.mode === "full"
      ? "Mode: FULL. This machine carries the whole setup out."
      : "Mode: HANDOVER. This machine cannot carry the whole setup out.",
    `  ${plan.modeReason}.`,
  );
  if (plan.mode === "full") {
    lines.push(
      `  It signs for: ${plan.signing.map((s) => s.label).join(", ")}.`,
      "  No Default rule is left: rule 0 is removed once the governance rule has authorized a real call.",
    );
  } else {
    lines.push(
      "  The creator's key alone holds rule 0 (threshold 1) while the team's rules are added.",
      "  Then it STOPS: the governance rule is not proven and rule 0 stays, until the team's",
      "  governance signers remove it with one governance proposal. UNTIL THEN THE CREATOR'S KEY",
      "  ALONE CAN CHANGE THE TREASURY AND THE TREASURY IS NOT SAFE TO FUND.",
    );
    if (i.deployer.disposable) {
      lines.push(
        "  That key exists only in this page: when the page closes nobody can use rule 0 any more,",
        "  and the team's governance signers remove it. Until they do, do not fund the treasury.",
      );
    }
  }
  lines.push("", "Steps:", ...plan.steps.map((s, k) => `  ${k + 1}. ${s.text}`));
  return lines.join("\n");
}

const FINDING_LABEL: Record<GovernFinding["severity"], string> = {
  critical: "CRITICAL",
  warning: "WARNING",
  info: "note",
};

/** Stroops as a number of lumens with up to seven places, "0.7892 XLM". */
export const lumens = (stroops: bigint): string =>
  formatUnits(stroops, { symbol: "XLM", decimals: 7 });

// ------------------------------------------------------------------------------------- cost

/**
 * What one setup call cost on testnet, charged fee in stroops, from a real setup of a 3 signer
 * treasury with one payout rule, observed 2026-12-19. These calls cannot be simulated before the
 * account exists, so the plan estimates them from these numbers and says so.
 *   add the governance rule   4,519,854  32fc49d23e761ee6d75ea1abc3aaab676da348252d35857997e01634c6c31571
 *     (the first call also paid to extend the shared policy contract's own rent; later calls did not)
 *   add the payout XLM rule     787,317  7881834124b436a1eb7b68efd9149a4a240ed12e3dc675ef29984b383dcd3d1c
 *   prove the governance rule 1,089,421  e849e72856c2edfb5ecda7232993c0bbbbca3f010a663036b1cc87beb7b7f32c
 *   remove rule 0                25,639  b9e0705d04f1df49bb997d3a18a4b6800b92271c11a3368937845ce327d5b80d
 *   deploy the account        1,468,957  7d19970aea42f6aee2c7641bea19c21dc75fc67a08299ae54ba629e39a7717ec
 * The constants round each of these up, and the allowance covers the shared policy's rent extension.
 */
export const SETUP_FEE_ESTIMATES = {
  addRule: 1_000_000n,
  perExtraSigner: 100_000n,
  prove: 1_500_000n,
  removeRule0: 300_000n,
  sharedRentAllowance: 4_000_000n,
  /** Added per Delegated signer in a rule's call: its nested authorization is part of the call. */
  perDelegatedSigner: 400_000n,
  /**
   * Rent for one stored entry, per day it is extended, and the fixed part of the transaction. Measured
   * on testnet 2026-12-19 by simulating the extension of an existing treasury's stored entries to
   * 60, 90, 120 and 179 days: one entry costs about 40,500 stroops for each day added.
   */
  extendPerEntryPerDay: 41_000n,
  extendFixed: 100_000n,
} as const;

/** A new account's instance has this many days of rent; its stored data has more, so this is the most an extension adds. */
const NEW_INSTANCE_DAYS = 7;

/**
 * How many rent-bearing entries the creation writes, rounded up: the account, one stored entry per
 * rule, per signer and two per installed policy (its record on the account and its settings in the
 * policy contract), the bootstrap rule that a handover leaves in place, and a deployed batch contract.
 */
export function ownEntryEstimate(plan: Omit<CreatePlan, "token">): bigint {
  const installs = plan.rules.reduce((n, r) => n + r.policies.length, 0);
  const bootstrap = plan.mode === "handover" ? 3 : 0;
  const batch = plan.input.batch?.kind === "deploy" ? 1 : 0;
  return BigInt(
    1 + plan.rules.length + plan.input.signers.length + 2 * installs + bootstrap + batch,
  );
}

export interface CostLine {
  readonly text: string;
  readonly stroops: bigint;
  /** True for the deployments (simulated); false for the calls that can only be estimated. */
  readonly simulated: boolean;
}

/** One transaction of the creation: what it is estimated to be charged, and what it offers (its bid). */
export interface StartStep {
  readonly text: string;
  readonly charge: bigint;
  readonly bid: bigint;
}

export interface CostEstimate {
  readonly lines: readonly CostLine[];
  /** What the creation is estimated to be charged in all. */
  readonly total: bigint;
  /** The steps in the order they are sent. */
  readonly steps: readonly StartStep[];
  /** What the paying account must hold to start: see `amountToStart`. */
  readonly needed: bigint;
}

/**
 * What a step offers over what it is estimated to be charged, for the steps that cannot be
 * simulated first (the account they act on does not exist yet). It is the sender's own rule, so it
 * cannot drift from it: `executeSmart` declares the simulated resource fee with
 * `RESOURCE_FEE_MARGIN_PERCENT` on top and adds the inclusion bid (`inclusionFee`, between its floor
 * and its cap), and the network checks the payer's balance against that bid. The estimated charge
 * is a rounded-up resource fee, so the most such a step can bid is the charge with the margin plus
 * one inclusion bid.
 *
 * What the plan cannot know before the account exists: the real resource fee of the call (it is
 * simulated against the account at send time, and the estimate here is a measured, rounded-up
 * figure), and the inclusion bid at send time, which follows the fee statistics of the moment. The
 * plan takes the inclusion bid as read when it is made (the floor when it was not read) and no more
 * margin than the sender's own.
 */
export const STEP_BID_PERCENT = BigInt(100 + RESOURCE_FEE_MARGIN_PERCENT);

/** What the rent extension offers over its estimated charge: the margin it declares on its simulated fee (the rent price can move by a ledger or two before inclusion). */
export const EXTENSION_BID_PERCENT = BigInt(100 + RENT_FEE_MARGIN_PERCENT);

/**
 * The amount the paying account must hold to start: the largest, over the steps in order, of what
 * the steps before are estimated to be charged plus this step's bid. An account with the total but
 * not this amount stops half way, with a treasury that is built only in part.
 */
export function amountToStart(steps: readonly StartStep[]): bigint {
  let charged = 0n;
  let most = 0n;
  for (const step of steps) {
    const need = charged + step.bid;
    if (need > most) most = need;
    charged += step.charge;
  }
  return most;
}

/** What deploying the account cost in the measured setup (the first call of the list above), stroops, rounded up. */
export const DEPLOY_FEE_MEASURED = 1_500_000n;

/** The fees of the plan: the deployments from simulation, the later calls from `SETUP_FEE_ESTIMATES`. */
export function estimateCreateCost(
  plan: CreatePlan,
  simulated: {
    readonly deploy: bigint;
    readonly batchDeploy?: bigint;
    /** What the sender bids for inclusion now (see `inclusionFee`); without it the floor. */
    readonly inclusionBid?: bigint;
    /** The rent price measured now (see `measureExtendRate`); without it the figure measured on 19 December. */
    readonly extendRate?: { readonly perEntryPerDay: bigint; readonly fixed: bigint };
  },
): CostEstimate {
  const lines: CostLine[] = [];
  const steps: StartStep[] = [];
  const inclusion = simulated.inclusionBid ?? INCLUSION_FEE_FLOOR_STROOPS;
  const asStep = (
    text: string,
    charge: bigint,
    percent: bigint,
    add = 0n,
    bidsInclusion = false,
  ): StartStep => ({
    text,
    charge: charge + add,
    // A call sent through the sender's own rule bids its inclusion on top of the margin; a
    // deployment is sent as simulated. The extension does the same (see maxFeeOf).
    bid: ((charge + add) * percent + 99n) / 100n + (bidsInclusion ? inclusion : 0n),
  });
  // The later calls cannot be simulated before the account exists, so they are the fees measured on
  // 19 December scaled by how much more a deployment costs now than it did then: on 22 December 2026
  // deploying cost about 7 times its measured price and every call after it about 6 times its own.
  const scale = (x: bigint): bigint =>
    simulated.deploy > DEPLOY_FEE_MEASURED ? (x * simulated.deploy) / DEPLOY_FEE_MEASURED : x;
  if (plan.input.batch?.kind === "deploy") {
    lines.push({
      text: "deploy the batch contract",
      stroops: simulated.batchDeploy ?? 0n,
      simulated: true,
    });
    // A deployment is sent with exactly the simulated fee as its bid.
    steps.push(asStep("deploy the batch contract", simulated.batchDeploy ?? 0n, 100n));
  }
  lines.push({ text: "deploy the account", stroops: simulated.deploy, simulated: true });
  steps.push(asStep("deploy the account", simulated.deploy, 100n));
  const n = BigInt(plan.input.signers.length);
  const extra = n > 3n ? (n - 3n) * SETUP_FEE_ESTIMATES.perExtraSigner : 0n;
  const delegated = BigInt(plan.input.signers.filter((s) => s.ref.kind === "delegated").length);
  const nested = plan.mode === "full" ? delegated * SETUP_FEE_ESTIMATES.perDelegatedSigner : 0n;
  const allowance = scale(SETUP_FEE_ESTIMATES.sharedRentAllowance);
  let first = true;
  for (const r of plan.rules) {
    const stroops = scale(SETUP_FEE_ESTIMATES.addRule + extra + nested);
    lines.push({ text: `add the rule "${r.name}"`, stroops, simulated: false });
    // Whoever adds the first rule also pays the shared policy contracts' own rent (the allowance below).
    steps.push(
      asStep(`add the rule "${r.name}"`, stroops, STEP_BID_PERCENT, first ? allowance : 0n, true),
    );
    first = false;
  }
  if (plan.mode === "full") {
    const prove = scale(SETUP_FEE_ESTIMATES.prove + nested);
    const remove = scale(SETUP_FEE_ESTIMATES.removeRule0 + nested);
    lines.push({ text: "prove the governance rule", stroops: prove, simulated: false });
    lines.push({ text: "remove rule 0", stroops: remove, simulated: false });
    steps.push(asStep("prove the governance rule", prove, STEP_BID_PERCENT, 0n, true));
    steps.push(asStep("remove rule 0", remove, STEP_BID_PERCENT, 0n, true));
  }
  lines.push({
    text: "allowance for the shared policy contracts' own rent, paid by whoever touches them first",
    stroops: allowance,
    simulated: false,
  });
  const days = plan.input.extendDays;
  if (days !== undefined) {
    const added = BigInt(Math.max(0, Math.ceil(days) - NEW_INSTANCE_DAYS));
    const stroops =
      (simulated.extendRate?.fixed ?? SETUP_FEE_ESTIMATES.extendFixed) +
      ownEntryEstimate(plan) *
        added *
        (simulated.extendRate?.perEntryPerDay ?? SETUP_FEE_ESTIMATES.extendPerEntryPerDay);
    const text = `extend the treasury's own entries to ${days} days (about ${ownEntryEstimate(plan)} entries)`;
    lines.push({ text, stroops, simulated: false });
    steps.push(asStep(text, stroops, EXTENSION_BID_PERCENT, 0n, true));
  }
  return {
    lines,
    total: lines.reduce((a, l) => a + l.stroops, 0n),
    steps,
    needed: amountToStart(steps),
  };
}

/**
 * What the account can spend: its balance minus the reserve it must keep (the network's base
 * reserve, read by the caller, per entry) and what its offers promised. Never below zero.
 */
export function spendableStroops(
  account: SpendableRecord,
  baseReserve: bigint = DEFAULT_BASE_RESERVE_STROOPS,
): bigint {
  const spendable = classicSpendable(account, baseReserve);
  return spendable < 0n ? 0n : spendable;
}

/**
 * What the network charges now against what this product's cost figures were first measured at: a
 * deployment (simulated) and keeping an entry longer (simulated), each as a multiple, and when it
 * was read.
 */
export interface NetworkPrices {
  readonly deploy: number;
  /** Absent when the rent price could not be read. */
  readonly rent?: number;
  readonly readAt: string;
}

/** From this multiple on, a price is far above its usual level and the plan says so. */
export const HIGH_PRICE_FACTOR = 10;

/** The part of the sentence every front end and the demo recognize the refusal by. */
export const PRICE_REFUSAL_MARK = "holding more data than it is meant to";

/** The cause, in words for a person. */
export const PRICE_CAUSE = `The test network is ${PRICE_REFUSAL_MARK}, which makes every write and every day of storage far more expensive.`;

export const pricesElevated = (p: NetworkPrices | undefined): boolean =>
  p !== undefined && (p.deploy >= HIGH_PRICE_FACTOR || (p.rent ?? 0) >= HIGH_PRICE_FACTOR);

/** Stroops as XLM with two decimals, for sentences a person reads. */
export const xlmText = (stroops: bigint): string =>
  (Number(stroops < 0n ? 0n : stroops) / 1e7).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const timesText = (p: NetworkPrices | undefined): string =>
  pricesElevated(p) ? ` (about ${Math.round(p?.deploy ?? 1)} times its usual cost)` : "";

/** One sentence for the plan screen: how far above their usual level the fees are, and why. */
export function priceNotice(p: NetworkPrices): string {
  return `Fees on the test network are about ${Math.round(p.deploy)} times their usual level. ${PRICE_CAUSE}`;
}

/**
 * The warning shown before anyone starts a creation, or nothing when the fees are ordinary: the
 * fees are far above their usual level, so a creation costs far more than usual.
 */
export function priceWarning(p: NetworkPrices): string | undefined {
  if (!pricesElevated(p)) return undefined;
  return `${priceNotice(p)} Creating a treasury costs far more than usual right now, so wait for the fees to fall if you can; the plan shows the exact cost before anything is sent.`;
}

/**
 * A sentence for a person when the paying account holds less than the creation costs (add funds or
 * wait for the fees to fall), else undefined. Nothing has been sent.
 */
export function fundsProblem(
  cost: CostEstimate,
  spendable: bigint,
  prices?: NetworkPrices,
): string | undefined {
  if (spendable >= cost.needed) return undefined;
  const cause = pricesElevated(prices) ? ` ${PRICE_CAUSE}` : "";
  const help = pricesElevated(prices)
    ? "Add funds to the account or wait for the fees to fall, then run this again; nothing was sent."
    : "Add funds to the account and run this again; nothing was sent.";
  const now = `Creating this treasury costs about ${xlmText(cost.total)} XLM now${timesText(prices)}`;
  const start =
    cost.needed > cost.total
      ? `, and the paying account needs ${xlmText(cost.needed)} XLM to start it because a step must offer more than it is finally charged, but it can spend ${xlmText(spendable)} XLM.`
      : `, and your account can spend ${xlmText(spendable)} XLM.`;
  return `${now}${start}${cause} ${help}`;
}

/** The full screen: the plan, the linter's findings, and the cost. */
export function renderCreatePlan(
  plan: CreatePlan,
  cost?: CostEstimate,
  spendable?: bigint,
  prices?: NetworkPrices,
  fundedLater = false,
): string {
  const checks = passkeyCheckLines(plan.input.signers.map((s) => s.ref));
  const lines = [planBody(plan), ...(checks.length > 0 ? ["", ...checks] : []), "", "Findings:"];
  if (plan.findings.length === 0) lines.push("  none.");
  for (const f of plan.findings) lines.push(`  ${FINDING_LABEL[f.severity]}  ${f.message}`);
  if (cost) {
    lines.push("", "Cost (fees and rent, paid by the creator):");
    for (const l of cost.lines) {
      lines.push(
        `  ${lumens(l.stroops).padStart(14)}  ${l.text}${l.simulated ? "" : " (estimated)"}`,
      );
    }
    lines.push(
      `  ${lumens(cost.total).padStart(14)}  total`,
      ...(cost.needed > cost.total
        ? [
            `  ${lumens(cost.needed).padStart(14)}  needed in the account to start (a step must offer more than it is finally charged)`,
          ]
        : []),
      "  The deployments are read from a simulation; the costs after deployment cannot be simulated",
      "  before the account exists, so they are ESTIMATED from fees measured on testnet. The real",
      "  charge can be lower or higher than an estimated line. What the paying account must hold to",
      "  start carries a margin over each step's estimate.",
    );
    if (prices && pricesElevated(prices)) lines.push(`  ${priceNotice(prices)}`);
    if (spendable !== undefined) {
      lines.push(
        fundedLater
          ? "  The paying key holds nothing yet: the test network's faucet funds it with 10,000 XLM only after you confirm."
          : `  The paying account can spend ${lumens(spendable < 0n ? 0n : spendable)}.`,
      );
    }
  }
  return lines.join("\n");
}

// --------------------------------------------------------------------------------- running it

const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * How many approvals a full setup collects: the governance signers this machine signs for approve
 * each step that the account itself must authorize (adding each rule, proving the governance rule,
 * removing the setup rule). A handover collects none: the paying key holds the setup rule.
 */
export function setupApprovals(plan: CreatePlan): {
  readonly steps: number;
  readonly perStep: number;
  readonly total: number;
} {
  if (plan.mode !== "full") return { steps: 0, perStep: 0, total: 0 };
  const steps = plan.rules.length + 2;
  const perStep = plan.signing.length;
  return { steps, perStep, total: steps * perStep };
}

/** One sentence, said before the first prompt, on how many a full setup asks for and why. */
export function setupApprovalsSentence(plan: CreatePlan): string {
  const { steps, perStep, total } = setupApprovals(plan);
  if (total === 0) {
    return "No passkey prompt is needed to create this treasury: the paying key holds the setup rule until your governance signers remove it. One prompt follows later, to propose removing it.";
  }
  const rules = plan.rules.length;
  return `This creation asks for ${total} passkey prompts in a row: each of the ${perStep} governance passkeys approves each of the ${steps} setup steps (adding ${rules === 1 ? "the rule" : `the ${rules} rules`}, proving the governance rule works, and removing the setup rule), because the treasury's governance rule must authorize every one of them.`;
}

/** The keys the plan needs opened from the keystore to carry it out: who signs, in the order they are used. */
export function signingKeyNames(plan: CreatePlan): string[] {
  const names = new Set<string>();
  const members = plan.input.memberKeys ?? [];
  const nameOf = (address: string): string | undefined =>
    members.find((k) => k.address === address)?.name;
  for (const s of plan.signing) {
    if (s.ref.kind === "external" && s.keyName) names.add(s.keyName);
    else if (s.classic) {
      for (const a of memberKeysToSign(
        s.classic,
        members.map((k) => k.address),
      )) {
        const n = nameOf(a);
        if (n) names.add(n);
      }
    } else if (s.address) {
      const n = nameOf(s.address);
      if (n) names.add(n);
    }
  }
  return [...names];
}

/**
 * The approver of a full setup: for each governance signer this machine signs for, a real
 * approval of the proposal (an Ed25519 signature, or a nested authorization for a Delegated
 * signer), as many as governance needs. `keys` maps a G address to its opened key.
 */
export function createApprover(plan: CreatePlan, keys: ReadonlyMap<string, Keypair>): Approver {
  const members = (plan.input.memberKeys ?? []).map((k) => k.address);
  const need = (address: string): Keypair => {
    const kp = keys.get(address);
    if (!kp) throw new Error(`The key for ${address} was not opened`);
    return kp;
  };
  return async (proposal: SmartProposal) => {
    const out = [];
    for (const s of plan.signing) {
      if (s.ref.kind === "external") {
        out.push(signEd25519(roundTrip(proposal), need(s.address as string), s.ref.verifier));
      } else if (s.classic) {
        const chosen = memberKeysToSign(s.classic, members).map(need);
        out.push(await signDelegatedAsClassic(roundTrip(proposal), s.classic.address, chosen));
      } else {
        out.push(await signDelegated(roundTrip(proposal), need(s.address as string)));
      }
    }
    return out;
  };
}

/**
 * The salt that decides this treasury's address: a hash of the whole plan text (with the paying
 * account in it). Running the same plan from the same key again, after a deployment whose result
 * was never seen, so finds the account the first run made instead of making a second one; changing
 * anything in the plan (the name included) is a new treasury.
 */
export const deploySalt = (plan: Omit<CreatePlan, "token">): Uint8Array =>
  sha256(utf8(`motion-carried treasury\n${planBody(plan)}`));

/**
 * The parameters `setupSafeTreasury` takes for this plan. Full mode: rule 0 is held by the
 * governance signers and the setup runs to the end. Handover: rule 0 is held by the deployer's
 * key alone (threshold 1), the team's rules are added, and the setup stops there.
 */
export function createSetupParams(
  plan: CreatePlan,
  run: {
    readonly deployer: Keypair;
    readonly keys: ReadonlyMap<string, Keypair>;
    /** The deployed batch contract, when the plan deploys one first. */
    readonly batchContract?: string;
    readonly onStep?: SetupParams["onStep"];
    readonly onDeployed?: SetupParams["onDeployed"];
    /** Continue on this account an earlier run left part way (see `SetupParams.continueOn`). */
    readonly continueOn?: string;
    /**
     * Collects the governance approvals of a full setup where they are not keystore keys (a browser
     * asking its passkeys). Without it the keystore approver is used.
     */
    readonly approve?: Approver;
  },
): SetupParams {
  const batchContract =
    plan.input.batch?.kind === "existing" ? plan.input.batch.contract : run.batchContract;
  if (plan.input.batch?.kind === "deploy" && !batchContract) {
    throw new Error("The batch contract has not been deployed yet");
  }
  const template: TemplateParams = {
    ...plan.template,
    ...(batchContract ? { batchContract } : {}),
  };
  const shared = {
    template,
    deployer: run.deployer,
    salt: deploySalt(plan),
    ...(run.onStep ? { onStep: run.onStep } : {}),
    ...(run.onDeployed ? { onDeployed: run.onDeployed } : {}),
    ...(run.continueOn ? { continueOn: run.continueOn } : {}),
  };
  if (plan.mode === "full") {
    return { ...shared, approve: run.approve ?? createApprover(plan, run.keys) };
  }
  const creator = ed25519Signer(TESTNET_CONTRACTS.ed25519Verifier, run.deployer.rawPublicKey());
  return {
    ...shared,
    bootstrap: { signers: [creator], threshold: 1 },
    stopAfterRules: true,
    approve: async (proposal) => [
      signEd25519(roundTrip(proposal), run.deployer, TESTNET_CONTRACTS.ed25519Verifier),
    ],
  };
}

/**
 * Where a handover stands, in words the creator can pass to the team. A page says its own control
 * first and the command line as the other way; the command line prints the commands.
 */
export function handoverInstructions(
  account: string,
  result: SetupResult,
  name?: string,
  surface: "command-line" | "web" = "command-line",
): string[] {
  const head = [
    "HANDOVER: THE TREASURY IS NOT SAFE TO FUND YET.",
    `  ${name ? `${name}: ` : ""}${account}`,
    "  The team's rules are in place and match the plan, but bootstrap rule 0 is still there and the",
    "  creator's key alone can change the treasury through it. The governance rule has not yet",
    "  authorized anything. Do not fund the treasury until rule 0 is gone.",
  ];
  const fails = `  (the governance rule is rule ${result.governanceRuleId}; if it cannot authorize the removal, the removal fails and rule 0 stays: nothing locks.)`;
  if (surface === "web") {
    return [
      ...head,
      "  The team's governance signers finish it with one governance proposal under their own rule.",
      '  On this page: press "Propose removing rule 0 as the passkey held here" below, and the other',
      "  signers approve it on its page. Or on the command line:",
      `    carried govern remove-rule ${account} --rule 0 --key NAME`,
      fails,
      "  After it runs, this treasury's page says it is finished (or on the command line: carried check",
      `  ${account}). Until then its page offers no faucet funding.`,
    ];
  }
  return [
    ...head,
    "  The team's governance signers finish it with one governance proposal under their own rule:",
    `    carried govern remove-rule ${account} --rule 0 --key NAME`,
    fails,
    `  After it runs, check the result with: carried check ${account}`,
    "  Until then carried treasury list marks this treasury NOT SAFE TO FUND.",
  ];
}
