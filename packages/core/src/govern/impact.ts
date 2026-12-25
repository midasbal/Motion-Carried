// What a change to a treasury would do to the proposals that are open, from two readings of the
// same check: the treasury now and the treasury as it would be after the change. Nothing is applied.
import type { Proposal } from "../proposals/model.js";
import {
  type Revalidation,
  type RevalidationState,
  revalidateProposal,
} from "../proposals/revalidate.js";
import type { ImpactEffect, ImpactItem, ImpactReport } from "./types.js";

/** Approvals that count, over every chunk that has not run. */
function counted(rv: Revalidation): number {
  let n = 0;
  for (const c of rv.chunks) {
    if (c.executed) continue;
    for (const a of c.approvals) if (a.counts) n += 1;
  }
  return n;
}

const codesOf = (rv: Revalidation): Set<string> =>
  new Set([...rv.findings, ...rv.chunks.flatMap((c) => c.findings)].map((f) => f.code));

/** The first temporary block of a check, from its chunks or from the proposal as a whole (a spending limit). */
const temporaryBlock = (rv: Revalidation) =>
  [...rv.chunks.flatMap((c) => c.findings), ...rv.findings].find(
    (f) => f.severity === "block" && !f.permanent,
  );

function judge(
  before: Revalidation,
  after: Revalidation,
): { effect: ImpactEffect; detail: string; lockout?: true } {
  const was = counted(before);
  const will = counted(after);
  const afterCodes = codesOf(after);
  if (afterCodes.has("sequence-moved") && !codesOf(before).has("sequence-moved")) {
    return {
      effect: "killed-by-sequence",
      detail:
        "its transaction uses a sequence number the change uses or passes, so it can never be submitted; a new proposal is needed",
    };
  }
  if (after.invalid && !before.invalid) {
    const why = after.chunks
      .flatMap((c) => c.findings)
      .find((f) => f.permanent && f.severity === "block");
    if (why?.code === "lockout") {
      return {
        effect: "cannot-run",
        lockout: true,
        detail: `Together with this change it would leave no rule that can change the treasury itself, so it could never run: ${why.message}`,
      };
    }
    return {
      effect: "cannot-run",
      detail: `it can never run again${why ? `: ${why.message}` : ""}; a new proposal is needed`,
    };
  }
  if (after.held && !before.held) {
    const why = temporaryBlock(after);
    return {
      effect: "held",
      detail: `it would be held with its approvals kept${why ? `: ${why.message}` : ""}`,
    };
  }
  if (before.held && !after.held) {
    const why = temporaryBlock(before);
    return {
      effect: "released",
      detail: `it is held now${why ? ` (${why.message})` : ""} and this change lifts the hold${after.ready ? ": it would be ready to run" : ", but it would still wait for approvals"}`,
    };
  }
  if (will > was && afterCodes.has("approval-revived")) {
    return {
      effect: "revived",
      detail: `approvals counted ${was} before, ${will} after: a returning key's old approvals count again (they bind to the key)`,
    };
  }
  if (will < was) {
    return {
      effect: "loses-approvals",
      detail: `approvals counted ${was} before, ${will} after${after.ready ? "" : "; it would no longer be ready"}`,
    };
  }
  if (before.ready && !after.ready) {
    return { effect: "loses-approvals", detail: "it would no longer be ready to run" };
  }
  return { effect: "unaffected", detail: "no change" };
}

/** The one sentence for a list of open proposals that was read only in part. */
export const IMPACT_CUT =
  "The treasury has more open proposals than this reads, so the ones past the first are not judged here.";

/**
 * Judge every proposal against the treasury now and after the change. Pass the treasury as it
 * would be (smart: the rules after the change, through `projectRules`; classic: the account with
 * the new signers and thresholds and with the sequence number of the change's own transaction, so
 * a proposal at or below it is reported dead). Use `revalidateProposal` only, never
 * `applyRevalidation`: nothing here changes a stored proposal.
 */
export function impactOnProposals(
  proposals: readonly Proposal[],
  now: RevalidationState,
  after: RevalidationState,
  caveats: readonly string[] = [],
): ImpactReport {
  const items: ImpactItem[] = proposals.map((p) => {
    try {
      const verdict = judge(revalidateProposal(p, now), revalidateProposal(p, after));
      return {
        proposalId: p.id,
        ...(p.label === undefined ? {} : { label: p.label }),
        status: p.status,
        ...verdict,
      };
    } catch (e) {
      return {
        proposalId: p.id,
        ...(p.label === undefined ? {} : { label: p.label }),
        status: p.status,
        effect: "unknown" as const,
        detail: `could not be judged: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  });
  return {
    items,
    caveats: [
      "A signer added by this change has no signer id yet, so approvals that would be revived by adding a key back cannot be predicted from here; they are judged when the change has run.",
      ...caveats,
    ],
  };
}
