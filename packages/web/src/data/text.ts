import { plain, whyText } from "@motion-carried/core";

/**
 * Text the program laid out in lines of its own (a note, a plan, a result of a check): control
 * characters are escaped, only the line breaks stay, so a break shows as a break and never as the
 * escape of one. Text from outside is still made safe one field at a time before it goes in.
 */
export const plainBlock = (s: string): string => plain(s, { keep: "\n" });

/** Why a read failed, as one plain line a page can show: what a chain or a pool said never reaches the page unfiltered. */
export const failureText = (e: unknown): string => plain(whyText(e));

/**
 * Why something failed, every line of it, for a page that shows a list of problems (a payee list
 * names each bad line). Never raw: control characters are escaped, only the line breaks stay.
 */
export const failureLines = (e: unknown): string =>
  plain(e instanceof Error ? e.message : String(e), { keep: "\n" });

/** A Unix time as "2026-12-21 10:30 UTC". */
export const utcMinute = (seconds: number): string =>
  `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** A Unix time as "2026-12-21". */
export const utcDay = (seconds: number): string =>
  new Date(seconds * 1000).toISOString().slice(0, 10);

/** The first eight characters of an id, how people name a proposal or a token. */
export const short = (id: string): string => id.slice(0, 8);

/**
 * What a read or step that has waited a while says: who is slow, for how long, and whether anything
 * was sent. `what` is the thing waited for, usually "the proposal from the pool": only the source
 * after "from" is named ("The pool is slow to answer (12 s). Nothing was sent. It may still answer.").
 * The button beside it says what to do, so the line does not.
 */
export function stillWaitingText(what: string, seconds: number, sends = false): string {
  const at = what.lastIndexOf(" from ");
  const source = at < 0 ? what : what.slice(at + " from ".length);
  const named = `${source.charAt(0).toUpperCase()}${source.slice(1)}`;
  const verb = source.includes(" and ") ? "are" : "is";
  return `${named} ${verb} slow to answer (${seconds} s).${sends ? "" : " Nothing was sent."} It may still answer.`;
}
