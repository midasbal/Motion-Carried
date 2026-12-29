import type { NetworkConfig } from "../network.js";
import type { LookalikeWindow } from "../payout/book.js";
import {
  checkProposalPayees,
  type PayeeBook,
  type ProposalPayeeCheck,
} from "../payout/proposal-check.js";
import type { PoolClient } from "../pool/client.js";
import { type ConfirmationPlan, confirmationPlan, decodesOf } from "./confirm.js";
import type { ChainReaders } from "./inflight.js";
import type { Proposal } from "./model.js";
import { type ProposalScreen, screenOfProposal } from "./screen.js";
import type { ProposalView } from "./view.js";

export interface ConfirmScreenOptions {
  /** The short id a person types; the proposal's own by default. */
  readonly token?: string;
  /** The token is typed whatever the decode says (every execute). */
  readonly alwaysTyped?: boolean;
  /** Further reasons the token is typed. */
  readonly reasons?: readonly string[];
  /**
   * Run the payee guard of a signer who approves: first-time payees are typed back and a
   * look-alike or a dust sender makes the token typed. Without it the payees are not checked.
   */
  readonly payees?: { readonly book?: PayeeBook; readonly lookalike?: LookalikeWindow };
  /** Why nothing is read when there are no readers, in a few words. */
  readonly notRead?: string;
  /** A screen of this same proposal that was just made (by `screenOfProposal`): used as it is, so the treasury is not read a second time. */
  readonly screen?: ProposalScreen;
}

/** Everything a person sees and is asked before signing or sending a proposal. */
export interface ConfirmScreen {
  readonly view: ProposalView;
  /** True when the treasury's state was read and failed: the view is not a check of the live rules. */
  readonly stateFailed: boolean;
  /** Plain sentences about what could not be read, to show with the view. */
  readonly notes: readonly string[];
  /** The payee guard's findings; absent when it was not asked for. */
  readonly payeeCheck?: ProposalPayeeCheck;
  readonly plan: ConfirmationPlan;
}

/**
 * The confirm screen of a proposal in one call, the same for the CLI and the web app: the decode
 * checked against the chain (`screenOfProposal`), the payee guard (`checkProposalPayees`) and the
 * plan that says what must be typed (`confirmationPlan`).
 */
export async function confirmScreen(
  readers: ChainReaders | undefined,
  client: () => PoolClient,
  network: NetworkConfig,
  p: Proposal,
  opts: ConfirmScreenOptions = {},
): Promise<ConfirmScreen> {
  const screen: ProposalScreen =
    opts.screen ??
    (await screenOfProposal(readers, network, p, {
      ...(opts.notRead ? { notRead: opts.notRead } : {}),
    }));
  const payeeCheck = opts.payees
    ? await checkProposalPayees(client, readers ?? {}, p, opts.payees)
    : undefined;
  return confirmScreenFrom(screen, opts, payeeCheck);
}

/**
 * The confirm screen made from a screen and the payee guard's answer (absent: the payees are not
 * checked, or not yet). Reads nothing: `confirmScreen` is this after its reads, so the page can show
 * what needs no read first and the payee check once it has answered.
 */
export function confirmScreenFrom(
  screen: ProposalScreen,
  opts: ConfirmScreenOptions,
  payeeCheck?: ProposalPayeeCheck,
): ConfirmScreen {
  const critical = payeeCheck?.critical ?? [];
  const plan = confirmationPlan({
    token: opts.token ?? screen.view.shortId,
    decodes: decodesOf(screen.view),
    stateFailed: screen.stateFailed,
    reasons: [...critical.map((f) => `critical payee finding: ${f.code}`), ...(opts.reasons ?? [])],
    alwaysTyped: opts.alwaysTyped === true || critical.length > 0,
    firstPayees: payeeCheck?.firstPayees ?? [],
  });
  return {
    view: screen.view,
    stateFailed: screen.stateFailed,
    notes: screen.notes,
    ...(payeeCheck ? { payeeCheck } : {}),
    plan,
  };
}
