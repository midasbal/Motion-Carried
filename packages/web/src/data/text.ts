import { plain, whyText } from "@motion-carried/core";

/** Why a read failed, as one plain line a page can show: what a chain or a pool said never reaches the page unfiltered. */
export const failureText = (e: unknown): string => plain(whyText(e));

/** A Unix time as "2026-12-21 10:30 UTC". */
export const utcMinute = (seconds: number): string =>
  `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** A Unix time as "2026-12-21". */
export const utcDay = (seconds: number): string =>
  new Date(seconds * 1000).toISOString().slice(0, 10);

/** The first eight characters of an id, how people name a proposal or a token. */
export const short = (id: string): string => id.slice(0, 8);
