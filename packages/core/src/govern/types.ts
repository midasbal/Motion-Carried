// Shared shapes of the create and govern features: the findings a plan carries and the report of
// what a change does to the proposals that are open. Smart and classic produce the same shapes.
import type { ProposalStatus } from "../proposals/model.js";

export type GovernSeverity = "info" | "warning" | "critical";

/** One thing a person must read before a change is made. */
export interface GovernFinding {
  readonly code: string;
  readonly severity: GovernSeverity;
  readonly message: string;
}

/**
 * What a change would do to one open proposal of the same treasury, judged by the same check the
 * pool and the CLI run on every proposal (`revalidateProposal`) against the treasury's rules and
 * spending room as the change leaves them. Nothing is applied or stored. The report's caveats say
 * which limits of the check apply.
 */
export type ImpactEffect =
  /** Nothing about the proposal changes. */
  | "unaffected"
  /** Some approvals stop counting (a removed signer's, or a changed requirement). */
  | "loses-approvals"
  /** The proposal can never run again: a permanent block. */
  | "cannot-run"
  /** Held: it waits for something a later change can lift (a renewal of a rule's end). */
  | "held"
  /** It is held now and the change lifts the hold (a renewal of the rule whose end has passed). */
  | "released"
  /** Approvals that stopped counting would count again. Only possible when a removed key returns. */
  | "revived"
  /** Classic: the change uses a sequence number at or above the proposal's, so it can never be submitted. */
  | "killed-by-sequence"
  /** The proposal could not be judged (and why). */
  | "unknown";

export interface ImpactItem {
  readonly proposalId: string;
  readonly label?: string;
  readonly status: ProposalStatus;
  readonly effect: ImpactEffect;
  /** Plain words, with the approvals counted before and after when they change. */
  readonly detail: string;
  /** True when the proposal, run after this change, would leave no rule that can change the treasury. */
  readonly lockout?: true;
}

export interface ImpactReport {
  /** Every open proposal of the treasury the pool knows, in the order the pool lists them. */
  readonly items: readonly ImpactItem[];
  /** What this report cannot say (new signers have no ids yet, so a revival cannot be predicted; and so on). */
  readonly caveats: readonly string[];
  /** Set when the open proposals could not be read at all: the report is then empty and says why. */
  readonly unavailable?: string;
}
