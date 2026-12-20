import { slotAdvice, slotsOf } from "@motion-carried/core";
import { UsageError } from "../args.js";
import { openSlots } from "../payout.js";
import { privateReadsHint } from "../private-hint.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

export const slots: Command = {
  name: "slots",
  summary:
    "Show the sequence slots the open proposals of a classic treasury sit on, and what each waits on",
  usage: "carried slots --treasury ADDRESS",
  description:
    "A classic account's transactions must run in order of their sequence numbers, and two transactions on one number exclude each other. This lists every open chunk, and every cancelled proposal whose signed transaction is still valid (it holds its number until it expires), with its slot (1 is the next that can run). It says what each waits on or why it can never run, and when a slot has been abandoned offers the two ways out with the exact commands: a revocation that consumes the number, or rebuilding the proposals behind it.",
  positionals: [],
  options: { treasury: { type: "string", value: "ADDRESS", help: "the treasury: a G address" } },
  examples: ["carried slots --treasury GABC..."],
  async run(args, ctx) {
    const treasury = args.options.treasury as string | undefined;
    if (!treasury) throw new UsageError("--treasury is required.");
    const { chunks, accountSequence, truncated } = await openSlots(ctx, treasury, {
      withClosed: true,
    });
    if (chunks.length === 0) privateReadsHint(ctx, treasury);
    const rows = slotsOf(chunks, accountSequence, ctx.now());
    const advice = slotAdvice(rows);
    const lines = [
      `The account is at sequence number ${accountSequence}; the next transaction that can run uses ${accountSequence + 1n}.`,
      rows.length === 0 ? "No open classic proposals." : "",
      truncated
        ? "This treasury has more proposals than are read here: the slots below are the first ones only."
        : "",
      ...rows
        .sort((a, b) => a.slot - b.slot)
        .map(
          (r) =>
            `  slot ${String(r.slot).padStart(2)}  ${r.proposal.slice(0, 12)} chunk ${r.chunk}  ${r.status.padEnd(8)}  ${r.message}`,
        ),
      ...(advice.options.length > 0
        ? [
            "",
            "An abandoned slot is holding others back. Two ways out:",
            ...advice.options.map((o, i) => `  ${i + 1}. ${o}`),
            ...(advice.actions.length > 0
              ? [
                  "",
                  "Exact commands (replace NAME with your key; each asks you to confirm):",
                  ...advice.actions.flatMap((a) => [`  ${a.command}`, `      ${a.why}`]),
                ]
              : []),
          ]
        : []),
    ].filter((l, i, a) => !(l === "" && a[i - 1] === ""));
    emit(ctx, `${lines.join("\n")}\n`, {
      accountSequence: accountSequence.toString(),
      truncated,
      slots: rows.map((r) => ({ ...r, sequence: r.sequence.toString() })),
      stuck: advice.stuck.map((r) => `${r.proposal}:${r.chunk}`),
      options: advice.options,
      actions: advice.actions,
    });
    return 0;
  },
};
