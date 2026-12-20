import type { DecodedClassic, DecodedProposal } from "@motion-carried/core";
import { UsageError } from "./args.js";
import type { Io } from "./io.js";

/**
 * Every command that signs shows what it is about to sign, in full, and asks first. The rules:
 *
 *   routine action (a payout approval, a creator proof, a webhook): a terminal asks "y/N";
 *       --yes answers it for automation, unless the decode carries ANY warning, which --yes
 *       refuses.
 *   governance action (a rule, signer or policy change, an upgrade, a token approval, a sequence
 *       revocation) and every execute: a terminal asks for the proposal's short id to be typed;
 *       --yes is REFUSED.
 *   a payee the treasury has never paid: after the question, a terminal asks for the last 8
 *       characters of that address to be typed, one payee at a time.
 *
 * --expect ID is the unattended way past the warning and governance gates. ID is the short id the
 * command recomputed from the proposal, and a script derives it from the proposal id it already
 * holds, so it is a speed bump that catches a script handed the wrong proposal. It is not review:
 * nobody has read the decode. Only a person at a terminal reviews.
 */
export interface ConfirmOptions {
  readonly yes?: boolean;
  readonly expect?: string;
}

export const CONFIRM_OPTIONS = {
  yes: {
    type: "boolean",
    help: "answer the y/N question without asking; refused when the decode has any warning, for governance and for execute. The typed last-8 check of a first-time payee is skipped, not answered: each such payee is printed as a NOTE instead",
  },
  expect: {
    type: "string",
    value: "ID",
    help: "the short code this command must be about: the unattended way past warnings, governance and execute. For a proposal it is derived from the proposal id; for treasury create classic and govern classic it is the hash of the whole transaction the plan prints. It is a speed bump against running on the wrong proposal or plan, not review",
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
  /** The decode's warnings, as text. Any of them makes --yes refuse. */
  readonly warnings?: readonly string[];
  /** Full addresses of payees the treasury has never paid: each needs its last 8 characters typed. */
  readonly firstPayees?: readonly string[];
  /** Names this machine's payee book has for some of those addresses (shown in the note, never in the pool). */
  readonly payeeNames?: Readonly<Record<string, string>>;
}

/** How many characters of a never-paid payee a person types. */
const TYPED_TAIL = 8;

/**
 * Ask for the last characters of each address, one at a time. A person who types them has looked
 * at the end of the address, which is where a look-alike differs. A wrong answer stops everything.
 */
export async function requireTypedTail(io: Io, addresses: readonly string[]): Promise<void> {
  for (const address of new Set(addresses)) {
    if (!io.terminal) {
      throw new UsageError(
        "There is no terminal to type the end of a first-time payee's address on. Run it on a terminal, or name the proposal with --expect.",
      );
    }
    const tail = address.slice(-TYPED_TAIL);
    const typed = (
      await io.terminal.ask(
        `${address}\nThis treasury has never paid this address. Type its last ${TYPED_TAIL} characters to go on, anything else stops: `,
      )
    ).trim();
    if (typed !== tail) throw new Declined();
  }
}

/**
 * Under --yes or --expect the typed last-8 step is skipped (nobody is there to type). A run that
 * skipped it still leaves a record: one NOTE per first-time payee, whole address, with the name
 * the payee book holds for it when there is one.
 */
export function noteFirstPayees(a: ActionSummary, io: Io): void {
  for (const address of new Set(a.firstPayees ?? [])) {
    const name = a.payeeNames?.[address];
    io.err(
      `NOTE  First-time payee, not typed back because this ran unattended: ${address}${name ? ` (payee book: ${name})` : ""}. This treasury has never paid this address.\n`,
    );
  }
}

export async function confirmAction(a: ActionSummary, opts: ConfirmOptions, io: Io): Promise<void> {
  if (opts.expect !== undefined) {
    if (opts.expect !== a.token) {
      throw new UsageError(
        `--expect ${opts.expect} does not match: this is ${a.token}. Nothing was signed. A different proposal than the one you expected was reached.`,
      );
    }
    io.err(`Confirmed by --expect ${a.token}.\n`);
    noteFirstPayees(a, io);
    return;
  }
  if (opts.yes) {
    if (a.governance) {
      throw new UsageError(
        `--yes is not accepted for this action (${a.reasons?.join("; ") || a.verb}). Run it on a terminal and type the id, or name it with --expect ${a.token}.`,
      );
    }
    if (a.warnings && a.warnings.length > 0) {
      throw new UsageError(
        `--yes is not accepted: the decode carries ${a.warnings.length === 1 ? "a warning" : `${a.warnings.length} warnings`} (${a.warnings.join("; ")}). Read the decode above and run it on a terminal, or, once you have read it, name the proposal with --expect ${a.token}.`,
      );
    }
    noteFirstPayees(a, io);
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
  } else {
    const answer = (await io.terminal.ask(`${a.question} [y/N] `)).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") throw new Declined();
  }
  await requireTypedTail(io, a.firstPayees ?? []);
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

/** The decode's warnings as text, any severity. */
export function warningTexts(decodes: readonly Decoded[]): string[] {
  return decodes.flatMap((d) => d.warnings.map((w) => w.code));
}
