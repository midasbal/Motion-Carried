import type { Tone } from "./sheet.js";

/**
 * The first page's sheets, in order: the number and name on each one's tab, the id it can be linked by
 * and its colour. The foot lists them as the index of the ledger, so this is the one place the list is
 * written; a test holds every sheet's own tab and id equal to its row here.
 */
export interface LedgerEntry {
  readonly n: string;
  readonly name: string;
  readonly id: string;
  readonly tone: Tone;
}

export const LEDGER: readonly LedgerEntry[] = [
  { n: "01", name: "How it works", id: "how-it-works", tone: "blue" },
  { n: "02", name: "What you get", id: "what-you-get", tone: "amber" },
  { n: "03", name: "The standing order", id: "the-standing-order", tone: "green" },
  { n: "04", name: "The checks", id: "the-checks", tone: "red" },
  { n: "05", name: "The books", id: "the-books", tone: "green" },
  { n: "06", name: "Who it is for", id: "who-it-is-for", tone: "blue" },
  { n: "07", name: "Try it", id: "try-it", tone: "amber" },
  { n: "08", name: "Verify", id: "verify", tone: "red" },
  { n: "09", name: "Questions", id: "questions", tone: "amber" },
  { n: "10", name: "Make your own", id: "make-your-own", tone: "blue" },
];
