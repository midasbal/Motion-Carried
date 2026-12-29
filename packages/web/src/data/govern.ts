import type { MessageSigner } from "@motion-carried/core";
import {
  type ConfirmationPlan,
  type ConfirmScreen,
  chainOrderReads,
  composeAddSigner,
  composeExpiry,
  composeLimit,
  composeOrderCancel,
  composeOrderCreate,
  composeRemoveRule,
  composeRemoveSigner,
  composeThreshold,
  confirmScreen,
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
  type Proposal,
  parseAmount,
  plain,
  planGovernanceChange,
  proofSigner,
  proposerMessage,
  readableGovernLabel,
  readContractDecimals,
  type SignerRef,
  TESTNET_CONTRACTS,
  TESTNET_READ_SOURCE,
  whyText,
} from "@motion-carried/core";
import { confirmFacts } from "./approve.js";
import { type AppEnv, forOneDraft } from "./env.js";
import { withCoverage } from "./independent.js";
import { creatorOf, type Proposable, type ProposeTarget, placeholderProof } from "./propose.js";

/** A governance change as the page's form states it. Each kind is composed by core, as the command line composes it. */
export type GovernChange =
  /** The approvals a rule needs. */
  | { readonly kind: "threshold"; readonly rule: number; readonly to: number }
  /** Signers added to the rules named, or to every rule that carries the whole team; `thresholds` are `RULE=N`, as the command line takes them. */
  | {
      readonly kind: "signers-add";
      readonly signers: readonly SignerRef[];
      readonly rules: readonly number[];
      readonly thresholds: readonly string[];
    }
  /** Signers removed from the rules named, or from every rule that has them. */
  | {
      readonly kind: "signers-remove";
      readonly signers: readonly SignerRef[];
      readonly rules: readonly number[];
      readonly thresholds: readonly string[];
    }
  /** The spending limit per period of a payout rule, in whole units of its token. */
  | { readonly kind: "limit"; readonly rule: number; readonly amount: string }
  /** The end of a rule: days from now, a ledger, or none. */
  | {
      readonly kind: "expiry";
      readonly rule: number;
      readonly end: "days" | "ledger" | "none";
      readonly value?: number;
    }
  /** The removal of a rule. */
  | { readonly kind: "rule-remove"; readonly rule: number }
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
  ({
    "signers-add": "add-signer",
    "signers-remove": "remove-signer",
    "rule-remove": "remove-rule",
  })[c.kind as "signers-add" | "signers-remove" | "rule-remove"] ?? c.kind;

/** The operations a change stands for, composed by core from the treasury as it is now. */
export function governBuild(
  app: AppEnv,
  change: GovernChange,
  env: GovernEnv = governEnvOf(app),
  orderReads = chainOrderReads(env.server, env.network),
  decimalsOf: (token: string) => Promise<number | undefined> = (token) =>
    readContractDecimals(env.server, env.network, TESTNET_READ_SOURCE, token),
): (run: GovernRunBase) => Promise<GovernOp[]> {
  return async (run) => {
    switch (change.kind) {
      case "threshold":
        return composeThreshold({
          rules: run.rules,
          ruleTokens: [String(change.rule)],
          to: change.to,
          vocabulary: "web",
        });
      case "signers-add":
        return composeAddSigner({
          rules: run.rules,
          treasury: run.treasury,
          signers: change.signers,
          ...(change.rules.length > 0 ? { ruleTokens: change.rules.map(String) } : {}),
          thresholds: change.thresholds,
          vocabulary: "web",
        });
      case "signers-remove":
        return composeRemoveSigner({
          rules: run.rules,
          signers: change.signers,
          ...(change.rules.length > 0 ? { ruleTokens: change.rules.map(String) } : {}),
          thresholds: change.thresholds,
          vocabulary: "web",
        });
      case "limit":
        return composeLimit({
          rules: run.rules,
          ruleTokens: [String(change.rule)],
          amount: change.amount,
          decimalsOf,
          parseAmount,
          vocabulary: "web",
        });
      case "expiry":
        return composeExpiry({
          rules: run.rules,
          ledger: run.state.ledger,
          ruleTokens: [String(change.rule)],
          ...(change.end === "days" ? { untilDays: change.value as number } : {}),
          ...(change.end === "ledger" ? { untilLedger: change.value as number } : {}),
          ...(change.end === "none" ? { none: true } : {}),
          vocabulary: "web",
        });
      case "rule-remove":
        return composeRemoveRule({
          rules: run.rules,
          ruleTokens: [String(change.rule)],
          vocabulary: "web",
        });
      case "order-create":
        return composeOrderCreate(orderReads, run, change.order, parseAmount, undefined, "web");
      case "order-cancel":
        return composeOrderCancel(run.rules, String(change.rule), "web");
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
  page: AppEnv,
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
  const app = forOneDraft(page);
  const env = hooks.env ?? governEnvOf(app);
  const notes: string[] = [];
  let planned: PlannedGovernance;
  try {
    planned = await planGovernanceChange(env, {
      treasury: target.treasury,
      build: governBuild(app, change, env, hooks.orderReads),
      onLifetimeAdvice: (text) => notes.push(plain(text)),
      vocabulary: "web",
    });
  } catch (e) {
    const why = refusalOf(e);
    if (why !== undefined) return { kind: "refused", why };
    throw e;
  }
  const { plan, changeId } = planned;
  const proposal = await draftGovernanceProposal(env, planned, {
    creator: creatorOf(signer),
    label: label?.trim() ? label.trim() : readableGovernLabel(verbOf(change), plan),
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
  // The screen of the drafted change and the browser's independent check need only the proposal: they go at once.
  const [screenOf, independent] = await Promise.all([
    governScreen(app, proposal, changeId, governReasons(plan)),
    app.independent(proposal).then((found) => withCoverage(found, proposal)),
  ]);
  const confirm: ConfirmationPlan = screenOf.plan;
  return {
    kind: "ready",
    draft: {
      proposal,
      signer,
      changeId,
      shortId: screenOf.view.shortId,
      preview: plain(governPreviewLines(planned, "web").join("\n"), { keep: "\n " }),
      facts: confirmFacts(screenOf, independent),
      plan: confirm,
      independent,
      callsText: governCallsText(plan),
      notes,
      message: proposerMessage(proposal),
    },
  };
}

/**
 * The decode and the checks a signer confirms on when a governance change is proposed, with the
 * payee guard for a standing order's payee: no earlier payments are given, so every payee of an order
 * is a first-time one, its address typed back by its last characters.
 */
export function governScreen(
  app: AppEnv,
  proposal: Proposal,
  changeId: string,
  reasons: readonly string[],
): Promise<ConfirmScreen> {
  return confirmScreen(app.readers, () => app.client(false), app.network, proposal, {
    token: changeId,
    reasons,
    alwaysTyped: true,
    payees: {},
  });
}

/** Why a draft failed, as a sentence: a refusal of the change in core's words, or the failure's own. */
export const governFailure = (e: unknown): string => refusalOf(e) ?? plain(whyText(e));
