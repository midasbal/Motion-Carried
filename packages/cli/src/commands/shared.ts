import {
  type ClassicState,
  inspectProposal,
  isSmartChunk,
  PoolError,
  PoolTampered,
  type Proposal,
  type ProposalView,
  type RevalidationState,
  readClassicState,
  readSmartState,
  readTokenUnits,
  type SmartProposal,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  type TokenUnits,
  tokensNamed,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { type ConfirmOptions, confirmAction, governanceReasons, warningTexts } from "../confirm.js";
import { type Ctx, NATIVE_UNITS } from "../context.js";
import { loadBook, payeesDirectory } from "../payees.js";
import { renderView } from "../render.js";

/**
 * Said once on the first screen of a treasury creation: a proposal kept on a shared pool is public
 * by the treasury's address, so a team that wants its proposals private runs its own pool.
 */
export const POOL_PRIVACY_NOTE =
  "A proposal on a shared pool can be read by anyone who knows the treasury's address; a team that wants them private runs its own pool (npm run pool).";

/** What the chain said about the treasury: its state, or why there is none. */
interface StateRead {
  readonly state: RevalidationState | undefined;
  /** Set when a read was tried and failed; absent offline and where there is no reader. */
  readonly failure?: string;
}

async function readState(ctx: Ctx, p: Proposal): Promise<StateRead> {
  if (ctx.offline) return { state: undefined };
  try {
    if (p.kind === "smart") {
      if (ctx.network.name !== "testnet") return { state: undefined };
      return {
        state: await readSmartState(
          ctx.rpc(),
          ctx.network,
          p.treasury,
          TESTNET_READ_SOURCE,
          TESTNET_POLICIES,
          { units: NATIVE_UNITS, horizon: ctx.horizon() },
        ),
      };
    }
    return { state: (await readClassicState(ctx.horizon(), p.treasury)) as ClassicState };
  } catch (e) {
    const failure = e instanceof Error ? e.message : String(e);
    ctx.io.err(
      `Could not read the treasury from the chain (${failure}). The screen below shows only what the proposal itself holds: the live rules, the lockout check, the spending room and the contract code are NOT checked.\n`,
    );
    return { state: undefined, failure };
  }
}

/** The treasury as it is now, for a decode that names live rules and limits. Absent offline and where there is no reader. */
export async function stateOf(ctx: Ctx, p: Proposal): Promise<RevalidationState | undefined> {
  return (await readState(ctx, p)).state;
}

/**
 * The units to write the amounts of a smart proposal in: the network's own asset, plus the tokens
 * the proposal and the treasury's spending limits name, read from the chain. A token whose
 * decimals cannot be read is said so, and its amounts stay in base units.
 */
async function unitsFor(
  ctx: Ctx,
  p: Proposal,
  state: RevalidationState | undefined,
): Promise<TokenUnits> {
  const chunks = p.chunks.flatMap((c) =>
    isSmartChunk(c.signable) ? [c.signable as SmartProposal] : [],
  );
  const tokens = tokensNamed(chunks, state && "rules" in state ? state.rules : []);
  let units: TokenUnits = NATIVE_UNITS;
  let why = "this ran with --offline";
  if (!ctx.offline) {
    try {
      units = {
        ...NATIVE_UNITS,
        ...(await readTokenUnits(ctx.rpc(), ctx.network, TESTNET_READ_SOURCE, tokens)).units,
      };
      why = "the chain did not answer for it";
    } catch (e) {
      why = `the chain could not be read (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const unread = tokens.filter((t) => units[t] === undefined);
  if (unread.length > 0) {
    ctx.io.err(
      `The decimals of ${unread.join(", ")} could not be read (${why}), so amounts of ${unread.length === 1 ? "that token are" : "those tokens are"} shown in base units.\n`,
    );
  }
  return units;
}

interface Screen {
  readonly view: ProposalView;
  /** True when the treasury's state was read and failed: the screen is not a check of the live rules. */
  readonly stateFailed: boolean;
}

async function screenOf(ctx: Ctx, p: Proposal): Promise<Screen> {
  const read = await readState(ctx, p);
  const smartOnTestnet = p.kind === "smart" && ctx.network.name === "testnet";
  const units = smartOnTestnet ? await unitsFor(ctx, p, read.state) : undefined;
  const state =
    units && read.state && "rules" in read.state ? { ...read.state, units } : read.state;
  return { view: inspectProposal(p, state, units), stateFailed: read.failure !== undefined };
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
    /** Full addresses of payees this treasury has never paid: each is typed back, last 8 characters. */
    firstPayees?: readonly string[];
  },
  opts: ConfirmOptions,
): Promise<ProposalView> {
  const { view, stateFailed } = await screenOf(ctx, p);
  const reasons = [
    ...governanceReasons(view.chunks.map((c) => c.decode)),
    ...(stateFailed
      ? ["the treasury's live state could not be read, so nothing here was checked against it"]
      : []),
    ...(action.reasons ?? []),
  ];
  const decodes = view.chunks.map((c) => c.decode);
  ctx.io.err(renderView(view, { full: true }));
  await confirmAction(
    {
      verb: action.verb,
      token: action.token ?? view.shortId,
      governance: action.alwaysGovernance === true || reasons.length > 0,
      question: action.question,
      reasons,
      warnings: warningTexts(decodes),
      ...(action.firstPayees && action.firstPayees.length > 0
        ? {
            firstPayees: action.firstPayees,
            payeeNames: namesFor(
              ctx,
              p.treasury,
              action.firstPayees,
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

/** Plain explanation for the errors a pool or the chain can answer with. */
export function explain(e: unknown): string {
  if (e instanceof PoolError) return `${e.message} (${e.code})`;
  if (e instanceof PoolTampered) return e.message;
  return e instanceof Error ? e.message : String(e);
}

/** "10.5" with 7 places becomes 105000000n. Refuses anything that is not a plain positive decimal. */
export function parseAmount(text: string, decimals: number): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m)
    throw new UsageError(`"${text}" is not an amount. Write a plain number such as 12 or 12.5.`);
  const fraction = m[2] ?? "";
  if (fraction.length > decimals)
    throw new UsageError(`"${text}" has more than ${decimals} decimal places.`);
  const units =
    BigInt(m[1] as string) * 10n ** BigInt(decimals) +
    BigInt(fraction.padEnd(decimals, "0") || "0");
  if (units <= 0n) throw new UsageError("An amount must be more than zero.");
  return units;
}

export function emit(ctx: Ctx, human: string, data: Record<string, unknown>): void {
  ctx.io.out(ctx.json ? `${JSON.stringify(data)}\n` : human.endsWith("\n") ? human : `${human}\n`);
}
