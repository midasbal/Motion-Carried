// Finding an unfinished creation on the chain and saying what is left of it. A creation can stop
// half way (a closed tab, a lost connection, a failed step). The account then exists with the setup
// rule 0 and some or none of the team's rules. What it needs next is read from the chain, never
// from what a person remembers, and the same setup code carries on from there (`continueOn`).

import type { rpc } from "@stellar/stellar-sdk";
import { ContractNotFound, fetchContractWasmHash } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { planToken } from "../plan-token.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { type CreatePlan, ruleLines, signerLine } from "./create-plan.js";
import { type RuleView, readAccountRules, sameScope } from "./rules.js";
import { diffRules } from "./setup.js";
import { signerId } from "./signers.js";
import { bootstrapRule, TESTNET_POLICIES, templateRules } from "./template.js";

/** Who holds the setup rule 0 of an unfinished account. */
export type SetupRuleHolder = "team" | "creator";

/** What the chain says of an account a creation was meant to make. */
export type CreationState =
  /** The network has no such contract. */
  | { readonly kind: "absent" }
  /** The account is not an unfinished creation of this plan: `why` says what differs. */
  | { readonly kind: "other"; readonly why: string }
  /** No setup rule 0 is left and the rules are the plan's: nothing remains to do. */
  | { readonly kind: "finished" }
  /** The account exists with the setup rule 0 and some or none of the plan's rules. */
  | {
      readonly kind: "unfinished";
      readonly holder: SetupRuleHolder;
      /** The plan's rules already on the account, by name. */
      readonly done: readonly string[];
      /** The plan's rules still to add, by name. */
      readonly left: readonly string[];
    };

/**
 * Read an account and say how far a creation of `plan` got. `plan` is the plan the person made (its
 * paying key does not matter: the setup rule 0 is read as held by the team's governance signers,
 * or by a single Ed25519 key, the creator, as in a handover). Nothing is sent.
 */
export async function readCreationState(
  server: rpc.Server,
  network: NetworkConfig,
  plan: CreatePlan,
  account: string,
): Promise<CreationState> {
  let wasmHash: string;
  try {
    wasmHash = await fetchContractWasmHash(server, account);
  } catch (e) {
    if (e instanceof ContractNotFound) return { kind: "absent" };
    throw e;
  }
  if (wasmHash !== TESTNET_CONTRACTS.accountWasmHash) {
    return { kind: "other", why: "it does not run the account code this app deploys" };
  }
  if (plan.input.batch !== undefined) {
    return { kind: "other", why: "a plan with a batch contract cannot be carried on from here" };
  }
  const directory = plan.template.policies ?? TESTNET_POLICIES;
  const rules = await readAccountRules(server, network, directory, account, TESTNET_READ_SOURCE);
  const intended = templateRules(plan.template, account);
  const zero = rules.find((r) => r.id === 0);
  const rest = rules.filter((r) => r.id !== 0);
  const strange = rest.filter(
    (r) => !intended.some((s) => s.name === r.name && sameScope(r.scope, s.scope)),
  );
  if (strange.length > 0) {
    return {
      kind: "other",
      why: `it holds the rule "${strange[0]?.name}", which this plan does not intend`,
    };
  }
  if (!zero) {
    const problems = diffRules(rules, intended, directory);
    if (problems.length === 0 && !rules.some((r) => r.scope.kind === "default")) {
      return { kind: "finished" };
    }
    return { kind: "other", why: problems[0] ?? "it has a Default rule that is not rule 0" };
  }
  const holder = holderOf(zero, plan);
  if (!holder) {
    return { kind: "other", why: "its setup rule 0 is not held as this plan sets it up" };
  }
  // The rules found must be exactly as intended: a rule that differs is not the plan's.
  const done: string[] = [];
  const left: string[] = [];
  for (const spec of intended) {
    const found = rest.find((r) => r.name === spec.name && sameScope(r.scope, spec.scope));
    if (!found) left.push(spec.name);
    else if (diffRules([found], [spec], directory).length > 0) {
      return { kind: "other", why: `the rule "${spec.name}" on it differs from the plan` };
    } else done.push(spec.name);
  }
  return { kind: "unfinished", holder, done, left };
}

/** Who holds a rule 0, by its signers: the plan's governance signers, or one Ed25519 key. */
function holderOf(zero: RuleView, plan: CreatePlan): SetupRuleHolder | undefined {
  if (zero.scope.kind !== "default") return undefined;
  const team = bootstrapRule(plan.template);
  const ids = zero.signers.map(signerId).sort().join("|");
  if (ids === team.signers.map(signerId).sort().join("|")) return "team";
  const only = zero.signers.length === 1 ? zero.signers[0] : undefined;
  if (only?.kind === "external" && only.verifier === TESTNET_CONTRACTS.ed25519Verifier) {
    return "creator";
  }
  return undefined;
}

/** How a resumed creation reads before it starts: what is done, what is left, and what it asks for. */
export interface ResumeSummary {
  /** Plain lines: one per step of the creation, with whether the chain already has it. */
  readonly lines: readonly string[];
  /** Setup steps that need governance approval: each rule still to add, the proof, the removal. */
  readonly steps: number;
  readonly perStep: number;
  readonly prompts: number;
  /** Nothing can be done from here, and why in one sentence; absent when the creation can go on. */
  readonly blocked?: string;
}

/** The steps of a creation as the chain stands: what it has, what is left, and whether this page can go on. */
export function resumeSummary(
  plan: CreatePlan,
  state: Extract<CreationState, { kind: "unfinished" }>,
): ResumeSummary {
  const lines = [
    "The treasury account is deployed with the setup rule 0.",
    ...state.done.map((n) => `The rule "${n}" is added.`),
    ...state.left.map((n) => `The rule "${n}" still has to be added.`),
  ];
  if (state.holder === "creator") {
    if (state.left.length > 0) {
      return {
        lines,
        steps: 0,
        perStep: 0,
        prompts: 0,
        blocked:
          "The key that held the setup rule 0 was thrown away with the page that made it, so the rules still missing cannot be added; make a new treasury instead (this one holds no funds).",
      };
    }
    return {
      lines: [
        ...lines,
        "The setup rule 0 is still held by the creator's key alone: your governance signers remove it with one proposal.",
      ],
      steps: 0,
      perStep: 0,
      prompts: 0,
    };
  }
  if (plan.mode !== "full") {
    return {
      lines,
      steps: 0,
      perStep: 0,
      prompts: 0,
      blocked: `This browser cannot approve the remaining steps for your team: ${plan.modeReason}. Open this page in the browser that holds your governance passkeys.`,
    };
  }
  const perStep = plan.signing.length;
  const steps = state.left.length + 2;
  return {
    lines: [...lines, "Left to do: prove the governance rule works, then remove the setup rule 0."],
    steps,
    perStep,
    prompts: steps * perStep,
  };
}

/**
 * The text a person reads before finishing a creation, and the short code they type to say they
 * read it. It names the account, what the chain shows is done and left, who pays and how many
 * passkey prompts follow. The paying key is new and has no part in the treasury's authority.
 */
export function resumeText(
  plan: CreatePlan,
  account: string,
  summary: ResumeSummary,
): { readonly text: string; readonly token: string } {
  const name = plan.input.name ? ` "${plan.input.name}"` : "";
  const lines = [
    `Finish creating the smart treasury${name} at ${account} on ${plan.input.network}. The account already exists; nothing is deployed again.`,
    "",
    "What the chain shows now:",
    ...summary.lines.map((l) => `  ${l}`),
    "",
    "Paid for by a new key that this page makes only after you confirm, for this finish only: it pays every fee and rent, is not one of your team's signers and holds no rule of the treasury, is funded from the test network's faucet, is kept in memory and not saved, and is gone when the page closes.",
    "",
    "Signers:",
    ...plan.input.signers.map(signerLine),
    "",
    "Rules (as planned):",
    ...ruleLines(plan),
    "",
    summary.prompts > 0
      ? `Passkey prompts: ${summary.prompts} in a row, each of the ${summary.perStep} governance passkeys approving each of the ${summary.steps} remaining steps.`
      : "No passkey prompt is needed to carry out this part.",
  ];
  const text = lines.join("\n");
  return { text, token: planToken(text, 8) };
}
