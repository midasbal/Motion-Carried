import type { Stage } from "./values.js";
import "./lifecycle.css";

/**
 * Lifecycle (lifecycle.css): where a proposal is, in the words of the How it works card: Proposed,
 * Approved, Paid. A proposal that does not reach Paid ends in its own word instead: Refused (the
 * chain would no longer run it as approved), Expired (it ran out of time), Cancelled (its signers
 * stopped it). The stage it is at is in its tone and bold; the ones passed are in ink; the ones to
 * come are quiet. `stageOf` (values.ts) reads the pool's status (and, for a stopped one, the code of
 * its last step) into these words; a governance change says "Changed" where a payout says "Paid".
 */

const ENDS: Record<"refused" | "expired" | "cancelled", string> = {
  refused: "Refused",
  expired: "Expired",
  cancelled: "Cancelled",
};

export function Lifecycle({
  stage,
  purpose = "payout",
  wasApproved = false,
  testId,
}: {
  readonly stage: Stage;
  readonly purpose?: "payout" | "governance";
  /** For a stopped proposal: it had every approval before it stopped (its history went to ready). */
  readonly wasApproved?: boolean;
  readonly testId?: string;
}) {
  const last = purpose === "payout" ? "Paid" : "Changed";
  const stopped = stage === "refused" || stage === "expired" || stage === "cancelled";
  // A stopped proposal shows Approved only when it really had its approvals; its end word stands
  // where it would have gone next.
  const words = stopped
    ? ["Proposed", ...(wasApproved ? ["Approved"] : []), ENDS[stage]]
    : ["Proposed", "Approved", last];
  const at = stopped ? words.length - 1 : stage === "proposed" ? 0 : stage === "approved" ? 1 : 2;
  return (
    <ol className="lc" data-testid={testId} data-stage={stage}>
      {words.map((w, i) => {
        const state = i < at ? "past" : i === at ? (stopped ? "stopped" : "now") : "next";
        return (
          <li key={w} data-state={state} aria-current={i === at ? "step" : undefined}>
            <span className="lc-w">{w}</span>
          </li>
        );
      })}
    </ol>
  );
}
