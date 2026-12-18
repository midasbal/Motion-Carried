import {
  type ClassicState,
  inspectProposal,
  PoolError,
  PoolTampered,
  type Proposal,
  type ProposalView,
  type RevalidationState,
  readClassicState,
  readSmartState,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { type ConfirmOptions, confirmAction, governanceReasons } from "../confirm.js";
import { type Ctx, NATIVE_UNITS } from "../context.js";
import { renderView } from "../render.js";

/** The treasury as it is now, for a decode that names live rules and limits. Absent offline and where there is no reader. */
export async function stateOf(ctx: Ctx, p: Proposal): Promise<RevalidationState | undefined> {
  if (ctx.offline) return undefined;
  try {
    if (p.kind === "smart") {
      if (ctx.network.name !== "testnet") return undefined;
      return await readSmartState(
        ctx.rpc(),
        ctx.network,
        p.treasury,
        TESTNET_READ_SOURCE,
        TESTNET_POLICIES,
        {
          units: NATIVE_UNITS,
          horizon: ctx.horizon(),
        },
      );
    }
    return (await readClassicState(ctx.horizon(), p.treasury)) as ClassicState;
  } catch (e) {
    ctx.io.err(
      `Could not read the treasury from the chain (${e instanceof Error ? e.message : String(e)}); showing what the proposal itself holds.\n`,
    );
    return undefined;
  }
}

export async function viewOf(ctx: Ctx, p: Proposal): Promise<ProposalView> {
  return inspectProposal(
    p,
    await stateOf(ctx, p),
    ctx.network.name === "testnet" ? NATIVE_UNITS : undefined,
  );
}

/** Print a proposal's decode and ask before anything is signed. Returns the view that was shown. */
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
  },
  opts: ConfirmOptions,
): Promise<ProposalView> {
  const view = await viewOf(ctx, p);
  const reasons = [
    ...governanceReasons(view.chunks.map((c) => c.decode)),
    ...(action.reasons ?? []),
  ];
  ctx.io.err(renderView(view));
  await confirmAction(
    {
      verb: action.verb,
      token: action.token ?? view.shortId,
      governance: action.alwaysGovernance === true || reasons.length > 0,
      question: action.question,
      reasons,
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

export interface Payee {
  readonly to: string;
  readonly amount: string;
}

/** Payees come as ADDRESS:AMOUNT arguments or from a file of "address,amount" lines. */
export function parsePayees(args: readonly string[], fileText?: string): Payee[] {
  const out: Payee[] = [];
  for (const a of args) {
    const i = a.lastIndexOf(":");
    if (i < 1) throw new UsageError(`"${a}" is not ADDRESS:AMOUNT.`);
    out.push({ to: a.slice(0, i), amount: a.slice(i + 1) });
  }
  for (const line of (fileText ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (t === "" || t.startsWith("#")) continue;
    const [to, amount, ...rest] = t.split(",").map((x) => x.trim());
    if (!to || !amount || rest.length > 0 || /^address$/i.test(to)) {
      if (/^address$/i.test(to ?? "")) continue;
      throw new UsageError(`"${t}" is not "address,amount".`);
    }
    out.push({ to, amount });
  }
  if (out.length === 0)
    throw new UsageError("Give at least one payee: --payee ADDRESS:AMOUNT or --payees-file FILE.");
  return out;
}

export function emit(ctx: Ctx, human: string, data: Record<string, unknown>): void {
  ctx.io.out(ctx.json ? `${JSON.stringify(data)}\n` : human.endsWith("\n") ? human : `${human}\n`);
}
