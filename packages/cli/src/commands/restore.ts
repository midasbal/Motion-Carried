import {
  assertSigningAllowed,
  type EntryHealth,
  maxFeeOf,
  planRestore,
  priceText,
  type RestorePlan,
  readArchivalSettings,
  readEntries,
  restoredDays,
  runRestore,
  stroopsText,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import { KEY_OPTIONS, type KeyOptions } from "../secrets.js";
import type { Command } from "./command.js";
import {
  assertWithinMaxPrice,
  entriesOfKeys,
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

function planText(
  p: RestorePlan,
  what: string,
  payer: string,
  days: number,
  mostCharged: bigint,
): string {
  return [
    `Restore ${what} (plan code ${p.code})`,
    "",
    `Price: ${priceText(p.total)} in ${p.txs.length} ${p.txs.length === 1 ? "transaction" : "transactions"}, from simulation (the network refunds what is not used).`,
    ...(p.txs.length > 1
      ? p.txs.map(
          (t, i) => `  transaction ${i + 1}: ${t.keys.length} entries, ${priceText(t.total)}`,
        )
      : []),
    `Paid by: ${payer}. Anyone can restore an entry: no approval of the treasury's owners is needed, the payer only pays.`,
    needsOnHand(mostCharged),
    `A restored entry gets the network's minimum time to live, ${days.toFixed(0)} days; extend it afterwards with carried extend.`,
    "",
    `Archived entries to restore (${p.entries.length}):`,
    ...p.entries.map(planEntryLine),
  ].join("\n");
}

export const restore: Command = {
  name: "restore",
  summary: "Bring back archived entries of a treasury or contract (their rent ran out)",
  usage:
    "carried restore <treasury|contract> --key NAME [--dry-run] [--expect CODE]\n       carried restore --ledger-key XDR [--ledger-key XDR ...] --key NAME",
  description: [
    "Testnet only: mainnet is read only and this refuses it. An entry whose time to live ran out is archived: nothing that needs it works until it is restored. This finds the archived entries among everything the treasury or contract depends on (the balance entries of the native asset, the tokens its rules cover and those you name with --token or --pool-tokens are among them), or restores exactly the ledger keys given with --ledger-key, the form the archived-entry error prints.",
    "It prices the restore from simulation and shows the plan first: the price, who pays, what the payer must hold to submit it, and the plan code. Anyone can restore an entry; the payer only pays. You confirm by typing the plan code; --yes is refused; --expect CODE is the unattended way, and --max-price STROOPS refuses a plan that costs more. --dry-run shows the plan and stops, with no key.",
    "When nothing is archived it says so, sends nothing and asks for no key. A restored entry gets the network's minimum time to live (7 days on testnet): extend it afterwards with carried extend. After sending it reads the entries again and says what is live and for how long. If it stops half way it says which transactions landed; run the same command again.",
  ].join("\n\n"),
  positionals: [
    { name: "treasury", help: "a smart treasury or any contract (C address), or a saved name" },
  ],
  options: {
    "ledger-key": {
      type: "list",
      value: "XDR",
      help: "restore this ledger key (XDR, base64) instead of a treasury's dependencies; repeatable",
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
    "carried restore CABC... --dry-run",
    "carried restore CABC... --key ops",
    "carried restore --ledger-key AAAABg... --key ops --expect 1a2b3c4d",
  ],
  async run(args, ctx) {
    const o = args.options as KeyOptions & Record<string, unknown>;
    if (args.positionals.length > 1) {
      throw new UsageError(`Unexpected "${args.positionals[1]}". Give one treasury or contract.`);
    }
    assertSigningAllowed(ctx.network);
    if (ctx.offline)
      throw new UsageError("carried restore reads the chain and cannot run with --offline.");
    const keys = Array.isArray(o["ledger-key"]) ? (o["ledger-key"] as string[]) : [];
    if (keys.length > 0 && args.positionals.length > 0) {
      throw new UsageError("Give a treasury or contract, or --ledger-key, not both.");
    }
    if (keys.length === 0 && args.positionals.length === 0) {
      throw new UsageError(
        "Give a treasury or contract to restore, or a ledger key with --ledger-key.",
      );
    }
    const server = await serverFor(ctx, o);
    let what: string;
    let subject: string | undefined;
    let tokens: string[] = [];
    let entries: readonly EntryHealth[];
    let settings: Awaited<ReturnType<typeof readArchivalSettings>>;
    if (keys.length > 0) {
      const reading = await readEntries(server, ctx.network, entriesOfKeys(keys));
      entries = reading.entries;
      settings = await readArchivalSettings(server);
      what = `${keys.length === 1 ? "the entry" : `${keys.length} entries`} named by --ledger-key`;
    } else {
      const s = resolveSubject(ctx, args.positionals[0], o);
      if (s.classic) {
        emit(ctx, "A classic account has no rent: nothing to extend or restore.", {
          account: s.address,
          rent: false,
          restored: false,
        });
        return 0;
      }
      subject = s.address;
      tokens = await tokensToCheck(ctx, o, s.address);
      const read = await readSubject(server, ctx, s.address, tokens);
      entries = read.entries;
      settings = read.settings;
      what = s.address;
    }
    const plan = await planRestore(server, ctx.network, entries);
    if (plan.entries.length === 0) {
      const missing = entries.filter((e) => e.state === "missing");
      const live = entries.filter((e) => e.daysLeft !== undefined);
      const least =
        live.length > 0 ? Math.min(...live.map((e) => e.daysLeft as number)) : undefined;
      emit(
        ctx,
        [
          `Nothing is archived${least === undefined ? "" : `: every entry is live, the earliest has ${least.toFixed(1)} days left`}. Nothing was sent.`,
          ...(missing.length > 0
            ? [
                `${missing.length} entries were not found at all (neither live nor archived), so there is nothing to restore for them.`,
              ]
            : []),
        ].join("\n"),
        { restored: false, archived: 0, missing: missing.length, entries: entries.length },
      );
      return 0;
    }
    assertWithinMaxPrice(o, plan.total);
    const mostCharged = await maxFeeOf(server, plan.txs);
    const payer = o["dry-run"] === true ? undefined : await payerOf(ctx, o);
    ctx.io.err(
      `${planText(plan, what, payer?.address ?? "the account given with --key", restoredDays(settings), mostCharged)}\n\n`,
    );
    if (o["dry-run"] === true || !payer) {
      emit(ctx, "Dry run: nothing was sent.", {
        dryRun: true,
        code: plan.code,
        total: plan.total.toString(),
        transactions: plan.txs.length,
        entries: plan.entries.map((e) => ({ label: e.label, keyXdr: e.keyXdr })),
      });
      return 0;
    }
    await requireFunds(ctx, payer.address, plan.total, mostCharged);
    await confirmAction(
      {
        verb: "restore",
        token: plan.code,
        governance: true,
        question: `Restore ${plan.entries.length} archived entries for ${stroopsText(plan.total)}?`,
        reasons: ["it spends the payer's lumens"],
      },
      {
        ...(o.yes === true ? { yes: true } : {}),
        ...(typeof o.expect === "string" ? { expect: o.expect } : {}),
      },
      ctx.io,
    );
    const key = await openPayer(ctx, o, payer);
    const result = await runRestore(server, ctx.network, plan, key, (sent, i) => {
      ctx.io.err(
        `  sent ${i + 1} of ${plan.txs.length}: ${explorerTx(ctx.network.name, sent.outcome.hash)}\n`,
      );
    });
    if (result.stillArchived.length > 0) {
      throw new Error(
        `The transactions landed but ${result.stillArchived.length} entries are still not live: ${result.stillArchived.map((e) => e.label).join(", ")}.`,
      );
    }
    // Entries that could only be named once the first ones were back (an instance names its code).
    let more = 0;
    if (subject) {
      const again = await readSubject(server, ctx, subject, tokens);
      more = again.entries.filter((e) => e.state === "archived").length;
    }
    emit(
      ctx,
      [
        `Restored ${plan.entries.length} entries in ${result.hashes.length} ${result.hashes.length === 1 ? "transaction" : "transactions"}; the network charged ${priceText(result.feeCharged)}.`,
        ...result.hashes.map((h) => `  ${explorerTx(ctx.network.name, h)}`),
        `Every restored entry is live again with ${(result.daysAfter ?? 0).toFixed(1)} days left (the network's minimum is ${restoredDays(settings).toFixed(0)} days). Extend them with: carried extend ${subject ?? "TREASURY"} --key NAME`,
        ...(more > 0
          ? [
              `${more} more entries are archived now that the rest could be read: run carried restore ${subject} again.`,
            ]
          : []),
      ].join("\n"),
      {
        restored: true,
        code: plan.code,
        transactions: result.hashes,
        feeCharged: result.feeCharged.toString(),
        daysAfter: result.daysAfter,
        moreArchived: more,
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
