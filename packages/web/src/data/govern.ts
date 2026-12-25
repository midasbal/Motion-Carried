import type { MessageSigner } from "@motion-carried/core";
import {
  type ConfirmationPlan,
  type ConfirmScreen,
  chainOrderReads,
  composeOrderCancel,
  composeOrderCreate,
  composeThreshold,
  confirmationPlan,
  defaultGovernLabel,
  draftGovernanceProposal,
  type GovernEnv,
  type GovernOp,
  GovernRefused,
  type GovernRunBase,
  governCallsText,
  governPreviewLines,
  governReasons,
  InputRefused,
  type OrderCreateInput,
  OrderRefused,
  type PlannedGovernance,
  parseAmount,
  plain,
  planGovernanceChange,
  proofSigner,
  proposerMessage,
  screenOfProposal,
  TESTNET_CONTRACTS,
  whyText,
} from "@motion-carried/core";
import { confirmFacts } from "./approve.js";
import type { AppEnv } from "./env.js";
import { creatorOf, type Proposable, type ProposeTarget, placeholderProof } from "./propose.js";

/** A governance change as the page's form states it. Each kind is composed by core, as the command line composes it. */
export type GovernChange =
  /** The approvals a rule needs. */
  | { readonly kind: "threshold"; readonly rule: number; readonly to: number }
  /** A new standing order, as typed. */
  | { readonly kind: "order-create"; readonly order: OrderCreateInput }
  /** The removal of a standing order's rule. */
  | { readonly kind: "order-cancel"; readonly rule: number };

/** What core's planning and drafting need from this page: the chain, the pool, the clock. */
export function governEnvOf(app: AppEnv): GovernEnv {
  const server = app.readers.rpc;
  if (!server) throw new Error("No Soroban RPC is configured, so the treasury cannot be read.");
  return {
    server,
    ...(app.readers.horizon ? { horizon: app.readers.horizon } : {}),
    network: app.network,
    client: () => app.client(false),
    now: app.now,
  };
}

/** The word the command line uses for each kind: it names the proposal's default label. */
export const verbOf = (c: GovernChange): string =>
  c.kind === "threshold"
    ? "threshold"
    : c.kind === "order-create"
      ? "order-create"
      : "order-cancel";

/** The operations a change stands for, composed by core from the treasury as it is now. */
export function governBuild(
  app: AppEnv,
  change: GovernChange,
  env: GovernEnv = governEnvOf(app),
  orderReads = chainOrderReads(env.server, env.network),
): (run: GovernRunBase) => Promise<GovernOp[]> {
  return async (run) => {
    switch (change.kind) {
      case "threshold":
        return composeThreshold({
          rules: run.rules,
          ruleTokens: [String(change.rule)],
          to: change.to,
        });
      case "order-create":
        return composeOrderCreate(orderReads, run, change.order, parseAmount);
      case "order-cancel":
        return composeOrderCancel(run.rules, String(change.rule));
    }
  };
}

export interface GovernDraft extends Proposable {
  /** What a person typed to confirm: the id of the change. */
  readonly changeId: string;
  /** The preview: the rules now and after, every call, the findings, what it does to open proposals. */
  readonly preview: string;
  /** What a signer confirms on, one line each: the decode and the checks. */
  readonly facts: readonly string[];
  readonly callsText: string;
  /** Said once, before the plan, when a new order is judged against the network's lifetime limit. */
  readonly notes: readonly string[];
}

export type GovernDrafted =
  | { readonly kind: "refused"; readonly why: string }
  | { readonly kind: "ready"; readonly draft: GovernDraft };

/** A refusal of the change itself, in core's words, as opposed to a failure to read or reach something. */
const refusalOf = (e: unknown): string | undefined =>
  e instanceof GovernRefused || e instanceof InputRefused || e instanceof OrderRefused
    ? plain(e.message, { keep: "\n " })
    : undefined;

/**
 * Plan the change by core's planner and draft its proposal, and say what a signer confirms on. A
 * change core refuses (a lockout, a bad number, an order the policy would refuse) comes back as the
 * sentence core wrote; nothing is signed or posted here.
 */
export async function draftGovernance(
  app: AppEnv,
  target: ProposeTarget,
  change: GovernChange,
  signer: MessageSigner,
  label?: string,
  hooks: {
    readonly env?: GovernEnv;
    readonly orderReads?: ReturnType<typeof chainOrderReads>;
  } = {},
): Promise<GovernDrafted> {
  if (target.classic) {
    return {
      kind: "refused",
      why: "This is a classic treasury: its signers and thresholds are changed with the command line (carried govern classic).",
    };
  }
  const env = hooks.env ?? governEnvOf(app);
  const notes: string[] = [];
  let planned: PlannedGovernance;
  try {
    planned = await planGovernanceChange(env, {
      treasury: target.treasury,
      build: governBuild(app, change, env, hooks.orderReads),
      onLifetimeAdvice: (text) => notes.push(plain(text)),
    });
  } catch (e) {
    const why = refusalOf(e);
    if (why !== undefined) return { kind: "refused", why };
    throw e;
  }
  const { plan, changeId } = planned;
  const proposal = await draftGovernanceProposal(env, planned, {
    creator: creatorOf(signer),
    label: label?.trim() ? label.trim() : defaultGovernLabel(verbOf(change), plan),
  });
  // A proposer who is not a signer of the rule that authorizes the change is refused here, before a prompt.
  const allowed = proofSigner(
    target.state,
    proposal.chunks.map((c) => c.signable),
    placeholderProof(signer),
    [TESTNET_CONTRACTS.ed25519Verifier],
    [TESTNET_CONTRACTS.webauthnVerifier],
  );
  if (allowed === undefined) {
    throw new Error(
      `${creatorOf(signer)} is not a current signer of the rule that approves this change, so it cannot propose it. Nothing was signed.`,
    );
  }
  const screen = await screenOfProposal(app.readers, app.network, proposal, {});
  const confirm: ConfirmationPlan = confirmationPlan({
    token: changeId,
    decodes: screen.view.chunks.map((c) => c.decode),
    stateFailed: screen.stateFailed,
    reasons: governReasons(plan),
    alwaysTyped: true,
  });
  const independent = await app.independent(proposal);
  const screenOf: ConfirmScreen = {
    view: screen.view,
    stateFailed: screen.stateFailed,
    notes: screen.notes,
    plan: confirm,
  };
  return {
    kind: "ready",
    draft: {
      proposal,
      signer,
      changeId,
      shortId: screen.view.shortId,
      preview: plain(governPreviewLines(planned).join("\n"), { keep: "\n " }),
      facts: confirmFacts(screenOf, independent),
      plan: confirm,
      independent,
      callsText: governCallsText(plan),
      notes,
      message: proposerMessage(proposal),
    },
  };
}

/** Why a draft failed, as a sentence: a refusal of the change in core's words, or the failure's own. */
export const governFailure = (e: unknown): string => refusalOf(e) ?? plain(whyText(e));
