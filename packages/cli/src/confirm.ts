import type { DecodedClassic, DecodedProposal, ProposalView } from "@motion-carried/core";
import { UsageError } from "./args.js";
import type { Io } from "./io.js";

/**
 * Every command that signs shows what it is about to sign and asks first. The rule:
 *
 *   routine action (a payout approval, a creator proof, a webhook): a terminal asks "y/N";
 *       --yes answers it for automation.
 *   governance action (a rule, signer or policy change, an upgrade, a token approval, a sequence
 *       revocation) and every execute: a terminal asks for the proposal's short id to be typed;
 *       --yes is REFUSED. Automation can still run them, but only by naming what it expects with
 *       --expect ID, where ID is the short id the command itself recomputed from the proposal: a
 *       script that was handed a different proposal than it thinks fails here instead of signing.
 */
export interface ConfirmOptions {
  readonly yes?: boolean;
  readonly expect?: string;
}

export const CONFIRM_OPTIONS = {
  yes: {
    type: "boolean",
    help: "do not ask before a routine action (refused for governance and for execute)",
  },
  expect: {
    type: "string",
    value: "ID",
    help: "the short proposal id this command must be about; the only unattended way to run a governance action or execute",
  },
} as const;

export class Declined extends Error {
  constructor() {
    super("Stopped. Nothing was signed or sent.");
    this.name = "Declined";
  }
}

export interface ActionSummary {
  /** "approve", "execute", ... */
  readonly verb: string;
  /** The short id that must match --expect and that a person types for governance. */
  readonly token: string;
  readonly governance: boolean;
  /** One sentence naming what happens, shown in the question. */
  readonly question: string;
  /** Why this is governance, when it is, to explain a refusal. */
  readonly reasons?: readonly string[];
}

export async function confirmAction(a: ActionSummary, opts: ConfirmOptions, io: Io): Promise<void> {
  if (opts.expect !== undefined) {
    if (opts.expect !== a.token) {
      throw new UsageError(
        `--expect ${opts.expect} does not match: this is ${a.token}. Nothing was signed. A different proposal than the one you expected was reached.`,
      );
    }
    io.err(`Confirmed by --expect ${a.token}.\n`);
    return;
  }
  if (opts.yes) {
    if (a.governance) {
      throw new UsageError(
        `--yes is not accepted for this action (${a.reasons?.join("; ") || a.verb}). Run it on a terminal and type the id, or name it with --expect ${a.token}.`,
      );
    }
    return;
  }
  if (!io.terminal) {
    throw new UsageError(
      `There is no terminal to confirm on. Add --expect ${a.token}${a.governance ? "" : " or --yes"} to run it unattended.`,
    );
  }
  if (a.governance) {
    const typed = (
      await io.terminal.ask(`${a.question}\nType ${a.token} to ${a.verb}, anything else stops: `)
    ).trim();
    if (typed !== a.token) throw new Declined();
    return;
  }
  const answer = (await io.terminal.ask(`${a.question} [y/N] `)).trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") throw new Declined();
}

type Decoded = DecodedProposal | DecodedClassic;

/** Why a decode must be treated as governance: lines that change rules, power or carry a critical warning. */
export function governanceReasons(decodes: readonly Decoded[]): string[] {
  const reasons = new Set<string>();
  for (const d of decodes) {
    for (const l of d.lines) {
      if (l.kind === "governance") reasons.add("it changes rules, signers or policies");
      if (l.kind === "power") reasons.add("it can move any amount or replace code");
    }
    for (const w of d.warnings)
      if (w.severity === "critical") reasons.add(`critical warning: ${w.code}`);
  }
  return [...reasons];
}

export function viewGovernance(view: ProposalView): string[] {
  return governanceReasons(view.chunks.map((c) => c.decode));
}
