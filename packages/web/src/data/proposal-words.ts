import type { Stage } from "../design/kit/values.js";
import type { HistoryRow, ProposalPage } from "./proposal.js";
import { utcMinute } from "./text.js";

/**
 * The words of the proposal page's frame: the sentence under the title, the status, what a stopped
 * proposal says, the check band and the timeline. Pure, so each state is tested on its own.
 */

/** A Stellar address (G or C, 56 characters) said by its two ends, so a heading or a lead never holds a raw one. */
export function shortenAddresses(text: string): string {
  return text.replace(/\b([GC][A-Z2-7]{4})[A-Z2-7]{46}([A-Z2-7]{5})\b/g, "$1...$2");
}

export type Tone = "neutral" | "info" | "success" | "warning" | "error";

const nothingDone = (page: Pick<ProposalPage, "purpose">): string =>
  page.purpose === "governance" ? "Nothing changed." : "Nothing was paid.";

/** The page's one status, in a few words, with its tone. */
export function statusLine(
  page: Pick<ProposalPage, "purpose" | "needed">,
  stage: Stage,
  status: string,
  have: number,
): { readonly text: string; readonly tone: Tone } {
  switch (stage) {
    case "proposed": {
      const open = page.needed === undefined ? undefined : Math.max(0, page.needed - have);
      return {
        text:
          open === undefined
            ? "Collecting approvals"
            : `Waiting for ${open} more approval${open === 1 ? "" : "s"}`,
        tone: "info",
      };
    }
    case "approved":
      return {
        text: status === "executing" ? "Being carried out" : "Approved: ready to carry out",
        tone: "success",
      };
    case "done":
      if (status === "partially-executed") return { text: "Part of it ran", tone: "warning" };
      return { text: page.purpose === "governance" ? "Changed" : "Paid", tone: "success" };
    case "refused":
      return { text: "Refused by Stellar", tone: "error" };
    case "expired":
      return { text: "Expired", tone: "warning" };
    case "cancelled":
      return { text: "Cancelled", tone: "neutral" };
  }
}

/** The one sentence under the title: what it does, with every address said by its ends. */
export function leadOf(page: Pick<ProposalPage, "sentences" | "moreSentences">): string {
  const first = page.sentences[0];
  if (first === undefined) return "This proposal states nothing to read.";
  const more = page.sentences.length - 1 + page.moreSentences;
  return `${shortenAddresses(first)}${more > 0 ? ` (and ${more} more in it)` : ""}`;
}

/** The title: the drafter's name for it, else what kind of thing it is and its short id. */
export function titleOf(page: Pick<ProposalPage, "label" | "purpose" | "shortId">): string {
  if (page.label !== undefined && page.label !== "") return page.label;
  return `${page.purpose === "governance" ? "Governance change" : "Payout"} ${page.shortId}`;
}

export const labelOf = (page: Pick<ProposalPage, "purpose">): string =>
  page.purpose === "governance" ? "Governance change" : "Payout";

export interface Said {
  readonly tone: "success" | "warning" | "error" | "info";
  readonly title: string;
  readonly text: string;
}

/** What a proposal that has ended says, in place, once; undefined while it is still open. */
export function endedNotice(
  page: Pick<ProposalPage, "purpose" | "wasApproved">,
  stage: Stage,
  status: string,
): Said | undefined {
  const nothing = nothingDone(page);
  switch (stage) {
    case "done":
      if (status === "partially-executed") {
        return {
          tone: "warning",
          title: "Part of it ran",
          text: "Some steps landed and the rest did not. What ran is listed below; the others can be carried out again.",
        };
      }
      return {
        tone: "success",
        title: page.purpose === "governance" ? "The change was made" : "Paid",
        text: "Nothing is left to do: every step ran. The transactions are linked below.",
      };
    case "refused":
      return {
        tone: "error",
        title: "Refused by Stellar",
        text: `Stellar would no longer run it as approved (a rule changed or a limit is used up). ${nothing}`,
      };
    case "expired":
      return {
        tone: "warning",
        title: "Expired",
        text: page.wasApproved
          ? `It ran out of time before it was carried out. ${nothing}`
          : `It ran out of time before it had its approvals. ${nothing}`,
      };
    case "cancelled":
      return { tone: "info", title: "Cancelled", text: `A signer stopped it. ${nothing}` };
    default:
      return undefined;
  }
}

/** The check band: what this device did with the pool's answer, in plain words. */
export function checkBand(
  independent: { readonly blocked: string | undefined; readonly overridable: boolean },
  noun: string,
): Said & { readonly tone: "success" | "warning" | "error" } {
  if (independent.blocked === undefined) {
    return {
      tone: "success",
      title: `Your device rebuilt this ${noun} and checked it`,
      text: "It worked out what the proposal does from its raw bytes, on this device, and the fingerprint matches. Nothing here is taken from the pool on trust.",
    };
  }
  if (independent.overridable) {
    return {
      tone: "warning",
      title: `The second check of this ${noun} could not finish`,
      text: independent.blocked,
    };
  }
  return {
    tone: "error",
    title: "The check disagrees with the pool",
    text: `${independent.blocked} Do not approve this.`,
  };
}

const STEP_WORDS: Record<string, string> = {
  open: "Proposed and opened for approvals",
  revalidate: "Checked again against Stellar",
  "settle-chunk": "A step was carried out: the transaction landed",
  withdraw: "An approval was withdrawn",
  cancel: "Cancelled by a signer",
};

export interface TimelineRow {
  readonly id: string;
  readonly at: string;
  readonly title: string;
  readonly note?: string;
  readonly tone?: "success" | "warning" | "error";
}

/** The pool's history, each step in plain words with its tone. */
export function timelineOf(history: readonly HistoryRow[]): TimelineRow[] {
  return history.map((h, i): TimelineRow => {
    const refused = h.to === "invalidated" && h.event !== "cancel";
    const title = refused
      ? "Refused: it can no longer run as approved"
      : (STEP_WORDS[h.event] ?? h.note);
    const tone =
      h.to === "executed"
        ? "success"
        : refused
          ? "error"
          : h.to === "expired"
            ? "warning"
            : undefined;
    return {
      id: `${h.at}-${h.event}-${i}`,
      at: utcMinute(h.at),
      title,
      ...(h.note !== "" && h.note !== title ? { note: h.note } : {}),
      ...(tone === undefined ? {} : { tone }),
    };
  });
}

/** Who approved, as the slots name them: a passkey by its name, a key by its ends. */
export function approverName(signer: string): string {
  const name = signer.split(" ")[0] ?? signer;
  return name.length > 16 ? `${name.slice(0, 5)}...${name.slice(-5)}` : name;
}

/** The words for a proposal id that is not 64 hexadecimal characters. */
export const BAD_ID_TEXT =
  "A proposal id is 64 characters, 0 to 9 and a to f: the fingerprint of the proposal. The address of this page holds something else, so no proposal was looked up. Copy the id from the proposal's own link, or paste it on Verify.";

export const isProposalId = (id: string): boolean => /^[0-9a-f]{64}$/i.test(id);
