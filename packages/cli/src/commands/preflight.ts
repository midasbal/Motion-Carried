import { chooseInnerFee } from "@motion-carried/core";
import { UsageError } from "../args.js";
import { listWarnings, PAYEE_OPTIONS, preflightPayout, readPayees } from "../payout.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

const { "create-accounts": _c, ...READ_OPTIONS } = PAYEE_OPTIONS;

export const preflight: Command = {
  name: "preflight",
  summary: "Check a payee list against the chain, line by line, without creating anything",
  usage: "carried preflight <smart|classic> --treasury ADDRESS --payees-file FILE.csv",
  description:
    "Reads the payee list (strictly: every problem is named with its line), then asks the chain, in a few batched reads, whether each payment would go through: the destination account, the trustline and its authorization, a required memo, an issuer or contract destination, the treasury's funds after reserves and fees (classic) or its spending-limit headroom (smart), and whether each payee has been paid before or looks like one that has. A token's amounts are read with the decimals the token itself reports (a different --decimals is refused). It signs and posts nothing and needs no key. The answer is advisory until the transaction runs.",
  positionals: [
    { name: "kind", help: "smart (a C address treasury) or classic (a G address multisig)" },
  ],
  options: {
    treasury: {
      type: "string",
      value: "ADDRESS",
      help: "the treasury: a C address (smart) or a G address (classic)",
    },
    ...READ_OPTIONS,
    "create-accounts": {
      type: "boolean",
      help: "classic: judge XLM lines to missing accounts as account creations (at least 1 XLM)",
    },
    rule: {
      type: "number",
      value: "ID",
      help: "smart: the context rule id that approves payouts (default 0)",
    },
    "batch-contract": {
      type: "string",
      value: "CONTRACT",
      help: "smart: the treasury's batch payout contract",
    },
  },
  examples: [
    "carried preflight classic --treasury GABC... --payees-file payees.csv",
    "carried preflight smart --treasury CABC... --rule 1 --payees-file payees.csv --json",
  ],
  async run(args, ctx) {
    const o = args.options;
    const kind = args.positionals[0];
    if (kind !== "smart" && kind !== "classic")
      throw new UsageError(
        "Say which kind: carried preflight smart ... or carried preflight classic ...",
      );
    const treasury = o.treasury as string | undefined;
    if (!treasury) throw new UsageError("--treasury is required.");
    if (ctx.offline)
      throw new UsageError("A preflight reads the chain; it cannot run with --offline.");
    const lines = readPayees(o, kind);
    // The fee a proposal made now would carry (the network's recent median), counted against the treasury's balance.
    const treasuryFee =
      kind === "classic"
        ? BigInt((await chooseInnerFee(ctx.horizon())).baseFee) * BigInt(lines.length)
        : undefined;
    const run = await preflightPayout(ctx, {
      ...(treasuryFee !== undefined ? { treasuryFee } : {}),
      kind,
      treasury,
      lines,
      allowCreate: o["create-accounts"] === true,
      ...(o.rule !== undefined ? { rule: o.rule as number } : {}),
      ...(o["batch-contract"] ? { batchContract: o["batch-contract"] as string } : {}),
      ...(o.decimals !== undefined ? { decimals: o.decimals as number } : {}),
      ...(o["payees-dir"] ? { payeesDir: o["payees-dir"] as string } : {}),
      ...(o.lookalike ? { lookalike: o.lookalike as string } : {}),
    });
    const notes = listWarnings(o, kind).map((w) => `NOTE  ${w}`);
    emit(ctx, [...notes, run.text].join("\n"), {
      ok: run.report.ok,
      failures: run.report.failures,
      ledger: run.report.ledger,
      needsConfirmation: run.report.needsConfirmation,
      notes: run.notes,
      decimals: run.decimals,
      lines: run.report.lines,
      treasury: run.report.treasury,
      payees: run.report.payees,
    });
    return run.report.ok ? 0 : 1;
  },
};
