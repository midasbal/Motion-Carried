// A governance change from a person's choices to a proposal that is ready to post: read the
// treasury, compose the operations, plan them, preview, and draft. The command line and the web app
// both run these, so a change is planned, previewed and drafted once.
import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { amountText, tokenAmount } from "../accounts/decode-support.js";
import { liveLintContext } from "../accounts/pins.js";
import type { RuleView } from "../accounts/rules.js";
import type { SignerRef } from "../accounts/signers.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import type { NetworkConfig } from "../network.js";
import { durationText } from "../orders/describe.js";
import { lifetimeAdvice } from "../orders/plan.js";
import type { PoolClient } from "../pool/client.js";
import { type OpenProposalsOrWhy, openProposalsOrWhy } from "../pool/open-proposals.js";
import { createSmartProposal } from "../proposals/create.js";
import type { Proposal } from "../proposals/model.js";
import type { SmartState } from "../proposals/revalidate.js";
import { NATIVE_UNITS } from "../proposals/screen.js";
import { readSmartState } from "../proposals/state.js";
import { readArchivalSettings } from "../rent/ttl.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { plain } from "../text.js";
import { changeIdOf, signerLabeller } from "./compose.js";
import {
  type GovernOp,
  planSmartGovernance,
  readRuleStructs,
  type SmartGovernPlan,
  smartGovernCalls,
  structRulesOf,
} from "./smart.js";
import { smartPlanText } from "./smart-text.js";

/** What reading and planning a change needs: the chain, the pool, the clock. */
export interface GovernEnv {
  readonly server: rpc.Server;
  readonly horizon?: Horizon.Server;
  readonly network: NetworkConfig;
  readonly client: () => PoolClient;
  readonly now: () => number;
}

/** What a composer sees of the treasury it composes for. `named` is filled with the names it gives to signers. */
export interface GovernRunBase {
  readonly treasury: string;
  readonly state: SmartState;
  readonly rules: readonly RuleView[];
  readonly named: Map<string, string>;
}

export interface GovernPlanInput {
  readonly treasury: string;
  /** The operations a person asked for, composed from the treasury as it is now. */
  readonly build: (run: GovernRunBase) => Promise<GovernOp[]> | GovernOp[];
  /** The rule that authorizes the change (default: the governance rule). */
  readonly via?: number;
  /** How a signer is written; default: the whole address, with the names the composer gave. */
  readonly labelOf?: (named: ReadonlyMap<string, string>) => (s: SignerRef) => string;
  /** Told, once, what a new standing order is judged against, before the proposals are read. */
  readonly onLifetimeAdvice?: (text: string) => void;
  /** Whose words the hints and findings use: the command line's flags (default) or a page's fields. */
  readonly vocabulary?: "command-line" | "web";
}

/** A planned change: the treasury as read, the plan, and the id a person types to confirm it. */
export interface PlannedGovernance {
  readonly treasury: string;
  readonly state: SmartState;
  readonly plan: SmartGovernPlan;
  readonly changeId: string;
  readonly label: (s: SignerRef) => string;
}

/**
 * Read the treasury, compose the operations and plan them. Throws `InputRefused` from the
 * composer and `GovernRefused` when the change cannot be made (a lockout among the reasons).
 */
export async function planGovernanceChange(
  env: GovernEnv,
  input: GovernPlanInput,
): Promise<PlannedGovernance> {
  const { treasury } = input;
  const state = await readSmartState(
    env.server,
    env.network,
    treasury,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    { units: NATIVE_UNITS, ...(env.horizon ? { horizon: env.horizon } : {}) },
  );
  const lintCtx = await liveLintContext(env.server, treasury, state.rules);
  const run: GovernRunBase = { treasury, state, rules: state.rules, named: new Map() };
  const ops = await input.build(run);
  // A new standing order is judged against what the network keeps a stored entry alive for.
  const maxEntryTtl = ops.some((x) => x.kind === "add-order")
    ? (await readArchivalSettings(env.server)).maxEntryTtl
    : undefined;
  if (maxEntryTtl !== undefined) input.onLifetimeAdvice?.(lifetimeAdvice(maxEntryTtl));
  const open: OpenProposalsOrWhy = await openProposalsOrWhy(env.client(), treasury);
  const label = input.labelOf ? input.labelOf(run.named) : signerLabeller(new Map(), run.named);
  const plan = planSmartGovernance(
    {
      account: treasury,
      state,
      ops,
      ...(open.proposals ? { proposals: open.proposals } : {}),
      ...(open.unavailable ? { proposalsUnavailable: open.unavailable } : {}),
      ...(open.cut ? { proposalsCut: true } : {}),
      batchContracts: lintCtx.batchContracts ?? [],
      units: NATIVE_UNITS,
      ...(maxEntryTtl === undefined ? {} : { maxEntryTtl }),
      ...(input.via !== undefined ? { via: input.via } : {}),
      ...(input.vocabulary ? { vocabulary: input.vocabulary } : {}),
    },
    label,
  );
  return { treasury, state, plan, changeId: changeIdOf(plan), label };
}

/** The preview a person reads before anything is created: the rules now and after, every call, the findings, the impact on open proposals. */
export function governPreviewLines(
  p: PlannedGovernance,
  surface: "command-line" | "web" = "command-line",
): string[] {
  return smartPlanText(p.plan, {
    surface,
    label: p.label,
    units: NATIVE_UNITS,
    ledger: p.state.ledger,
  }).map((l) => plain(l, { keep: " " }));
}

/** Why the change id must be typed: every critical finding of the plan. */
export const governReasons = (plan: SmartGovernPlan): string[] =>
  plan.findings.filter((f) => f.severity === "critical").map((f) => `critical finding: ${f.code}`);

/** The label a governance proposal gets when a person gives none. */
export const defaultGovernLabel = (verb: string, plan: SmartGovernPlan): string =>
  `${verb.replace("-", " ")} (${plan.steps.length} call${plan.steps.length === 1 ? "" : "s"})`;

/**
 * The label a governance proposal gets on a page when a person gives none: a standing order reads as
 * a standing order with its terms, a spending limit in the units of its token, any other change as
 * its kind and its number of calls (the same label the command line uses for them).
 */
export function readableGovernLabel(verb: string, plan: SmartGovernPlan): string {
  const only = plan.steps.length === 1 ? plan.steps[0]?.op : undefined;
  let label: string | undefined;
  if (only?.kind === "add-order") {
    const t = only.terms;
    const payee = `${t.payee.slice(0, 6)}...${t.payee.slice(-6)}`;
    label = `Standing order: ${amountText(only.token, t.amount, NATIVE_UNITS)} to ${payee} every ${durationText(t.periodSeconds)}, ${t.payments} payment${t.payments === 1 ? "" : "s"}`;
  } else if (only?.kind === "set-limit") {
    const rule = plan.before.find((r) => r.id === only.ruleId);
    const token = rule?.scope.kind === "call" ? rule.scope.contract : undefined;
    label = `Spending limit of rule ${only.ruleId}${rule ? ` "${rule.name}"` : ""}: ${tokenAmount(token, only.limit, NATIVE_UNITS)} per period`;
  }
  return label === undefined ? defaultGovernLabel(verb, plan) : label.slice(0, 200);
}

/** How many calls the change makes, in words. */
export const governCallsText = (plan: SmartGovernPlan): string =>
  `${plan.steps.length} call${plan.steps.length === 1 ? "" : "s"}`;

/** Draft the proposal for a planned change: its calls, with the rule structs read from the account itself. */
export async function draftGovernanceProposal(
  env: GovernEnv,
  planned: PlannedGovernance,
  p: { readonly creator: string; readonly label: string },
): Promise<Proposal> {
  const structs = await readRuleStructs(
    env.server,
    env.network,
    planned.treasury,
    TESTNET_READ_SOURCE,
    structRulesOf(planned.plan),
  );
  const { calls, ruleIds } = smartGovernCalls(planned.plan, structs);
  return createSmartProposal(env.server, env.network, {
    account: planned.treasury,
    creator: p.creator,
    sourceAccount: TESTNET_READ_SOURCE,
    calls,
    ruleIds,
    now: env.now(),
    directory: TESTNET_POLICIES,
    units: NATIVE_UNITS,
    label: p.label,
  });
}
