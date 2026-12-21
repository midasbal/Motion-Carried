import {
  assertSigningAllowed,
  DEFAULT_HORIZON_DAYS,
  daysText,
  type ExtendPlan,
  maxFeeOf,
  planExtend,
  priceText,
  RentRefused,
  runExtend,
  stroopsText,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import { KEY_OPTIONS, type KeyOptions } from "../secrets.js";
import type { Command } from "./command.js";
import {
  assertWithinMaxPrice,
  daysOption,
  explorerTx,
  MAX_PRICE_OPTION,
  needsOnHand,
  openPayer,
  payerOf,
  planEntryLine,
  RENT_OPTIONS,
  readSubject,
  requireFunds,
  resolveSubject,
  serverFor,
  tokensToCheck,
} from "./rent-shared.js";
import { emit } from "./shared.js";

/** The plan as shown before anything is sent: the price first. */
function planText(p: ExtendPlan, subject: string, payer: string, mostCharged: bigint): string {
  return [
    `Extend ${subject} to ${p.horizonDays} days (plan code ${p.code})`,
    "",
    `Price: ${priceText(p.total)} in ${p.txs.length} ${p.txs.length === 1 ? "transaction" : "transactions"}, from simulation (the network refunds what is not used).`,
    ...(p.txs.length > 1
      ? p.txs.map(
          (t, i) => `  transaction ${i + 1}: ${t.keys.length} entries, ${priceText(t.total)}`,
        )
      : []),
    `Paid by: ${payer}. Anyone can extend any entry: the treasury's owners do not have to approve, and the payer only pays the rent.`,
    needsOnHand(mostCharged),
    "",
    `Entries to extend (${p.entries.length}):`,
    ...p.entries.map(planEntryLine),
    ...(p.leftAlone.length > 0
      ? [
          "",
          `Left alone (${p.leftAlone.length}): each is already within a day of ${p.horizonDays} days or past it.`,
          ...p.leftAlone.map(planEntryLine),
        ]
      : []),
    ...(p.unreachable.length > 0
      ? [
          "",
          `NOT reachable (${p.unreachable.length}): archived or missing entries cannot be extended; restore them first with carried restore.`,
        ]
      : []),
  ].join("\n");
}

export const extend: Command = {
  name: "extend",
  summary:
    "Extend the rent of every entry a treasury depends on, in as few transactions as possible",
  usage: "carried extend <treasury> [--days N] --key NAME [--dry-run] [--expect CODE]",
  description: [
    `Testnet only: mainnet is read only and this refuses it. Extends every entry the treasury depends on (see carried health) that is more than a day short of the horizon (--days, default ${DEFAULT_HORIZON_DAYS}), in as few transactions as the network's limits allow. The treasury's balance entries are among them for the native asset, the tokens its rules cover and the ones you name with --token or --pool-tokens; a token that is not named is not extended. Entries within a day of the horizon or past it are left alone and listed with the time they really have.`,
    "The plan comes first with its price from simulation, who pays (the account of --key), what the payer must hold to submit it, and the plan code. Anyone can extend an entry: no approval of the treasury's owners is needed, the payer only pays the rent.",
    "You confirm by typing the plan code; --yes is refused; --expect CODE is the unattended way, and --max-price STROOPS refuses a plan that costs more. --dry-run shows the plan and stops, with no key. When every entry already has the horizon left it says so and sends nothing. After sending it reads the entries again and says the new horizon, and fails if an entry still has less than asked. If it stops half way it says which transactions landed; run the same command again.",
  ].join("\n\n"),
  positionals: [
    { name: "treasury", help: "a smart treasury or any contract (C address), or a saved name" },
  ],
  options: {
    days: {
      type: "number",
      value: "N",
      help: `extend to N days from now (default ${DEFAULT_HORIZON_DAYS}; a horizon beyond the network's maximum is refused with the maximum named)`,
    },
    "dry-run": {
      type: "boolean",
      help: "show the plan and its price and stop: nothing is sent, no key is needed",
    },
    ...RENT_OPTIONS,
    ...MAX_PRICE_OPTION,
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried extend CABC... --days 120 --dry-run",
    "carried extend CABC... --key ops",
    "carried extend payroll --key ops --expect 1a2b3c4d",
  ],
  async run(args, ctx) {
    const o = args.options as KeyOptions & Record<string, unknown>;
    if (args.positionals.length > 1) {
      throw new UsageError(`Unexpected "${args.positionals[1]}". Give one treasury.`);
    }
    assertSigningAllowed(ctx.network);
    const subject = resolveSubject(ctx, args.positionals[0], o);
    if (subject.classic) {
      emit(ctx, "A classic account has no rent: nothing to extend or restore.", {
        account: subject.address,
        rent: false,
        extended: false,
      });
      return 0;
    }
    const days = daysOption(o, DEFAULT_HORIZON_DAYS);
    const server = await serverFor(ctx, o);
    const read = await readSubject(
      server,
      ctx,
      subject.address,
      await tokensToCheck(ctx, o, subject.address),
    );
    let plan: ExtendPlan;
    try {
      plan = await planExtend(server, ctx.network, read.entries, days, read.settings);
    } catch (e) {
      if (e instanceof RentRefused) throw new UsageError(e.message);
      throw e;
    }
    if (plan.entries.length === 0) {
      const lines = [
        `Nothing to extend: every live entry of ${subject.address} is already within a day of ${days} days or past it. Nothing was sent.`,
        ...(plan.leftAlone.length > 0
          ? [`Left alone (${plan.leftAlone.length}):`, ...plan.leftAlone.map(planEntryLine)]
          : []),
        ...(plan.unreachable.length > 0
          ? [
              `${plan.unreachable.length} archived or missing entries cannot be extended: carried restore ${subject.address} --key NAME`,
            ]
          : []),
      ];
      emit(ctx, lines.join("\n"), {
        account: subject.address,
        extended: false,
        horizonDays: days,
        unreachable: plan.unreachable.length,
      });
      return 0;
    }
    assertWithinMaxPrice(o, plan.total);
    const mostCharged = await maxFeeOf(server, plan.txs);
    const payer = o["dry-run"] === true ? undefined : await payerOf(ctx, o);
    ctx.io.err(
      `${planText(plan, subject.address, payer?.address ?? "the account given with --key", mostCharged)}\n\n`,
    );
    if (o["dry-run"] === true || !payer) {
      emit(ctx, "Dry run: nothing was sent.", {
        dryRun: true,
        account: subject.address,
        horizonDays: days,
        code: plan.code,
        total: plan.total.toString(),
        transactions: plan.txs.length,
        entries: plan.entries.map((e) => ({
          label: e.label,
          keyXdr: e.keyXdr,
          daysLeft: e.daysLeft,
        })),
      });
      return 0;
    }
    await requireFunds(ctx, payer.address, plan.total, mostCharged);
    await confirmAction(
      {
        verb: "extend",
        token: plan.code,
        governance: true,
        question: `Extend ${plan.entries.length} entries to ${days} days for ${stroopsText(plan.total)}?`,
        reasons: ["it spends the payer's lumens"],
      },
      {
        ...(o.yes === true ? { yes: true } : {}),
        ...(typeof o.expect === "string" ? { expect: o.expect } : {}),
      },
      ctx.io,
    );
    const key = await openPayer(ctx, o, payer);
    const result = await runExtend(server, ctx.network, plan, key, (sent, i) => {
      ctx.io.err(
        `  sent ${i + 1} of ${plan.txs.length}: ${explorerTx(ctx.network.name, sent.outcome.hash)}\n`,
      );
    });
    const days2 = result.after.map((e) => e.daysLeft ?? 0);
    const least = days2.length > 0 ? Math.min(...days2) : 0;
    if (result.short.length > 0) {
      throw new Error(
        `The transactions landed but ${result.short.length} entries still have less than ${days} days left: ${result.short.map((e) => e.label).join(", ")}. Run carried health ${subject.address} to see them.`,
      );
    }
    emit(
      ctx,
      [
        `Extended ${plan.entries.length} entries in ${result.hashes.length} ${result.hashes.length === 1 ? "transaction" : "transactions"}; the network charged ${priceText(result.feeCharged)}.`,
        ...result.hashes.map((h) => `  ${explorerTx(ctx.network.name, h)}`),
        `New horizon: every extended entry now has at least ${daysText(least)} days left (asked for ${days}). Check with: carried health ${subject.address}`,
      ].join("\n"),
      {
        extended: true,
        account: subject.address,
        horizonDays: days,
        code: plan.code,
        transactions: result.hashes,
        feeCharged: result.feeCharged.toString(),
        leastDaysLeft: least,
        entries: result.after.map((e) => ({
          label: e.label,
          keyXdr: e.keyXdr,
          liveUntil: e.liveUntil,
          daysLeft: e.daysLeft,
        })),
      },
    );
    return 0;
  },
};
