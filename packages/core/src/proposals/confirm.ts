import type { DecodedProposal } from "../accounts/decode.js";
import type { DecodedClassic } from "../classic/decode.js";

/**
 * What a person must do before anything is signed or sent, decided once for every program that
 * asks (the terminal of the CLI, the page of the web app). The rules:
 *
 *   routine action (a payout approval): a yes (the CLI's `--yes` answers it for automation, unless
 *       the decode carries any warning).
 *   governance action (a rule, signer or policy change, an upgrade, a token approval, a sequence
 *       revocation), a decode with a critical finding, a treasury whose live state could not be
 *       read, every execute, and any reason the caller adds: the proposal's short id typed.
 *   a payee the treasury has never paid: after that, the last 8 characters of its address typed,
 *       one payee at a time.
 *
 * Nothing here asks anyone anything: it says what must be asked and checks what was typed.
 */
export type Decoded = DecodedProposal | DecodedClassic;

/** How many characters of a never-paid payee a person types. */
export const TYPED_TAIL = 8;

export interface ConfirmationPlan {
  /** `type-id`: the token is typed. `yes-no`: a plain yes. */
  readonly kind: "type-id" | "yes-no";
  /** The short id that is typed (or given as the unattended `--expect`). */
  readonly token: string;
  /** Why the token must be typed, in words; empty for a plain yes. */
  readonly reasons: readonly string[];
  /** The decode's warnings, as codes, of any severity. */
  readonly warnings: readonly string[];
  /** Full addresses of payees the treasury has never paid, each typed back by its last characters. */
  readonly firstPayees: readonly string[];
  /** How many trailing characters of each such address are typed. */
  readonly typedTail: number;
}

/** The decode of every chunk of a proposal view, in order: what a confirmation is judged on. One place, so no screen reads them its own way. */
export const decodesOf = (view: {
  readonly chunks: readonly { readonly decode: Decoded }[];
}): readonly Decoded[] => view.chunks.map((c) => c.decode);

export interface ConfirmationInput {
  readonly token: string;
  readonly decodes: readonly Decoded[];
  /** True when the treasury's live state was tried and could not be read. */
  readonly stateFailed?: boolean;
  /** Further reasons the token must be typed (execute moves funds, a critical payee finding). */
  readonly reasons?: readonly string[];
  /** The token is typed whatever the decode says. */
  readonly alwaysTyped?: boolean;
  readonly firstPayees?: readonly string[];
}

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

export function confirmationPlan(input: ConfirmationInput): ConfirmationPlan {
  const reasons = [
    ...governanceReasons(input.decodes),
    ...(input.stateFailed
      ? ["the treasury's live state could not be read, so nothing here was checked against it"]
      : []),
    ...(input.reasons ?? []),
  ];
  return {
    kind: input.alwaysTyped === true || reasons.length > 0 ? "type-id" : "yes-no",
    token: input.token,
    reasons,
    warnings: warningTexts(input.decodes),
    firstPayees: [...new Set(input.firstPayees ?? [])],
    typedTail: TYPED_TAIL,
  };
}

/** Whether what was typed is the plan's token (spaces around it do not count). */
export const checkTypedId = (plan: Pick<ConfirmationPlan, "token">, text: string): boolean =>
  text.trim() === plan.token;

/** Whether what was typed is the end of the address: the characters a look-alike differs in. */
export const checkTypedTail = (address: string, text: string): boolean =>
  text.trim() === address.slice(-TYPED_TAIL);
