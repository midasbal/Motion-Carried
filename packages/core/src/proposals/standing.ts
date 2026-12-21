import { delegatedSigner, signerId } from "../accounts/signers.js";
import { nextChunk } from "./lifecycle.js";
import { isSmartChunk, type Proposal } from "./model.js";
import { type RevalidationState, revalidateProposal } from "./revalidate.js";

/** Whether the next chunk to run can run now, from the same revalidation the proposal screen shows. */
export interface NextChunkStanding {
  readonly nextChunkReady: boolean;
  /** 1-based number of the next chunk to run, or null when every chunk has run. */
  readonly next: number | null;
  /** Why not, in a sentence; absent when it can run. */
  readonly why?: string;
}

/** `runs` names what executes a proposal, in the program's own words (a command, a button). */
export function nextChunkStanding(
  p: Proposal,
  state: RevalidationState | undefined,
  runs: string,
): NextChunkStanding {
  const open = p.chunks.find((c) => c.state !== "executed");
  if (!open) return { nextChunkReady: false, next: null, why: "every chunk has already run" };
  const next = open.index + 1;
  if (!nextChunk(p)) {
    return {
      nextChunkReady: false,
      next,
      why: `chunk ${next} was sent and is not settled yet: ${runs} settles it from the chain`,
    };
  }
  if (!state) {
    return {
      nextChunkReady: false,
      next,
      why: "the treasury could not be read from the chain, so this is not known",
    };
  }
  const rv = revalidateProposal(p, state);
  const c = rv.chunks[open.index];
  const blocks = [...(c?.findings ?? []), ...rv.findings].filter((f) => f.severity === "block");
  if (blocks.length > 0) {
    return {
      nextChunkReady: false,
      next,
      why: [...new Set(blocks.map((f) => f.message))].join(" "),
    };
  }
  const unmet = (c?.rules ?? []).filter((r) => !r.met);
  if (unmet.length > 0) {
    return {
      nextChunkReady: false,
      next,
      why: unmet
        .map((r) => `${r.label} has ${r.counted} of ${r.required ?? "?"} approvals that count`)
        .join("; "),
    };
  }
  if (!c || c.waitingForEarlier) {
    return { nextChunkReady: false, next, why: "an earlier chunk has to run first" };
  }
  return { nextChunkReady: true, next };
}

/** The standing as a sentence. `how` names what runs the chunk, as `runs` above. */
export const standingLine = (n: NextChunkStanding, how: string): string =>
  n.next === null
    ? "Every chunk has run."
    : n.nextChunkReady
      ? `Chunk ${n.next} can run now: ${how} runs it.`
      : `Chunk ${n.next} cannot run yet: ${n.why}.`;

/** What a program says after it posted approvals: who has approved and whether the next chunk can run. */
export function approvedText(
  after: Proposal,
  standing: NextChunkStanding,
  how: string,
  lead = "Approved.",
): string {
  const approvers = new Set(after.approvals.map((a) => a.signer)).size;
  return `${lead} The proposal is ${after.status}; ${approvers} signer${approvers === 1 ? " has" : "s have"} approved. ${standingLine(standing, how)}`;
}

/**
 * Whether a classic account is a delegated signer of a rule the proposal uses, as the treasury has
 * the rules now. When the rules could not be read it says yes: the pool and the chain check it.
 */
export function delegateIsSigner(
  p: Proposal,
  state: RevalidationState | undefined,
  address: string,
): boolean {
  if (!state || !("rules" in state)) return true;
  const del = signerId(delegatedSigner(address));
  const used = new Set(
    p.chunks.flatMap((c) => (isSmartChunk(c.signable) ? c.signable.ruleIds : [])),
  );
  return state.rules
    .filter((r) => used.has(r.id))
    .some((r) => r.signers.some((s) => signerId(s) === del));
}
