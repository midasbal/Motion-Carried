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

/** What a read or step that has waited a while says: for what, how long, and what it means for the person. */
export function stillWaitingText(
  what: string,
  seconds: number,
  sends = false,
  canRetry = false,
): string {
  const ask = canRetry
    ? " Try again starts the same step again; after a minute without an answer it is stopped and says so."
    : " If it fails, a button offers to try again.";
  return `Still waiting for ${what} (${seconds} seconds so far).${sends ? "" : " Nothing was sent."} It may answer yet.${sends ? "" : ask}`;
}
