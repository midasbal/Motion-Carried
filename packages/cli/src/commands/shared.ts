import {
  type AddressNames,
  type ChainReaders,
  confirmationPlan,
  type Proposal,
  type ProposalScreen,
  type ProposalView,
  parseAmount as parseAmountText,
  policiesInstalledBy,
  type RevalidationState,
  readTreasuryState,
  renderView,
  screenOfProposal,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { type ConfirmOptions, confirmAction } from "../confirm.js";
import type { Ctx } from "../context.js";
import { keysDirectory, namesByAddress } from "../keystore.js";
import { loadBook, payeesDirectory } from "../payees.js";

/** Keystore names by address, for a screen that says who approved. */
export function keyNames(keysDir?: string): AddressNames {
  const names = namesByAddress(keysDirectory(keysDir));
  return (address) => names.get(address);
}

/**
 * Said once on the first screen of a treasury creation: who can read the plan on a shared pool, what
 * private reads change and what they do not.
 */
export const POOL_PRIVACY_NOTE =
  "A proposal on a shared pool can be read by anyone who knows the treasury's address unless its signers turn on private reads (carried treasury private on); the pool's operator can read everything either way, and a payment is public on the chain once it is paid. Running your own pool (npm run pool) is how to exclude the operator.";

/**
 * The chain readers a command hands to core. They are made on first use, so a read that needs
 * only Horizon never asks for an RPC (mainnet has no default one).
 */
export function chainReaders(ctx: Ctx): ChainReaders {
  return {
    get rpc() {
      return ctx.rpc();
    },
    get horizon() {
      return ctx.horizon();
    },
  };
}

/** The same, or none under --offline. */
const readersOf = (ctx: Ctx): ChainReaders | undefined =>
  ctx.offline ? undefined : chainReaders(ctx);

/** The sentences core says about what it could not read, on the error stream where they were always said. */
function sayNotes(ctx: Ctx, notes: readonly string[]): void {
  for (const note of notes) ctx.io.err(`${note}\n`);
}

const OFFLINE = { notRead: "this ran with --offline" } as const;

/** The treasury as it is now, for a decode that names live rules and limits. Absent offline and where there is no reader. */
export async function stateOf(ctx: Ctx, p: Proposal): Promise<RevalidationState | undefined> {
  const read = await readTreasuryState(readersOf(ctx), ctx.network, p, policiesInstalledBy(p));
  if (read.note) sayNotes(ctx, [read.note]);
  return read.state;
}

export async function screenOf(ctx: Ctx, p: Proposal): Promise<ProposalScreen> {
  const screen = await screenOfProposal(readersOf(ctx), ctx.network, p, OFFLINE);
  sayNotes(ctx, screen.notes);
  return screen;
}

export async function viewOf(ctx: Ctx, p: Proposal): Promise<ProposalView> {
  return (await screenOf(ctx, p)).view;
}

/** Names this machine's payee book holds for the given addresses; a book that cannot be read names nothing. */
function namesFor(
  ctx: Ctx,
  treasury: string,
  addresses: readonly string[],
  dir: unknown,
): Record<string, string> {
  const names: Record<string, string> = {};
  try {
    const book = loadBook(
      payeesDirectory(typeof dir === "string" ? dir : undefined),
      ctx.network.name,
      treasury,
    );
    for (const a of addresses) {
      const name = book.payees[a]?.name;
      if (name) names[a] = name;
    }
  } catch {
    // the book is a convenience; its absence changes nothing
  }
  return names;
}

/**
 * Print a proposal's decode and ask before anything is signed. Returns the view that was shown.
 * This is a confirm screen: every payee, token and contract address is printed in full, whatever
 * flags were given.
 */
export async function showAndConfirm(
  ctx: Ctx,
  p: Proposal,
  action: {
    verb: string;
    question: string;
    alwaysGovernance?: boolean;
    reasons?: string[];
    /** What must be typed (or given with --expect) instead of the shown proposal's own short id. */
    token?: string;
    /** For a proposal that is being drafted: see `ActionSummary.plan`. */
    plan?: { code: string; flags?: string };
    /** Full addresses of payees this treasury has never paid: each is typed back, last 8 characters. */
    firstPayees?: readonly string[];
  },
  opts: ConfirmOptions,
): Promise<ProposalView> {
  const { view, stateFailed } = await screenOf(ctx, p);
  const plan = confirmationPlan({
    token: action.token ?? view.shortId,
    decodes: view.chunks.map((c) => c.decode),
    stateFailed,
    ...(action.reasons ? { reasons: action.reasons } : {}),
    alwaysTyped: action.alwaysGovernance === true,
    ...(action.firstPayees ? { firstPayees: action.firstPayees } : {}),
  });
  ctx.io.err(renderView(view, { full: true, names: keyNames(opts["keys-dir"]) }));
  await confirmAction(
    {
      verb: action.verb,
      token: plan.token,
      ...(action.plan ? { plan: action.plan } : {}),
      governance: plan.kind === "type-id",
      question: action.question,
      reasons: [...plan.reasons],
      warnings: [...plan.warnings],
      ...(plan.firstPayees.length > 0
        ? {
            firstPayees: plan.firstPayees,
            payeeNames: namesFor(
              ctx,
              p.treasury,
              plan.firstPayees,
              (opts as Record<string, unknown>)["payees-dir"],
            ),
          }
        : {}),
    },
    opts,
    ctx.io,
  );
  return view;
}

/** "10.5" with 7 places becomes 105000000n: the one amount reader (core's), its refusal turned into a usage error. */
export function parseAmount(text: string, decimals: number): bigint {
  try {
    return parseAmountText(text, decimals);
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

/** The treasury a command is about: a G or a C address. */
export function treasuryAddress(value: string | undefined): string {
  if (!value || !(StrKey.isValidContract(value) || StrKey.isValidEd25519PublicKey(value))) {
    throw new UsageError("Give the treasury address (a C or G address).");
  }
  return value;
}

export function emit(ctx: Ctx, human: string, data: Record<string, unknown>): void {
  ctx.io.out(ctx.json ? `${JSON.stringify(data)}\n` : human.endsWith("\n") ? human : `${human}\n`);
}
