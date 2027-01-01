import "./approval-slots.css";

/**
 * ApprovalSlots (approval-slots.css): how many approvals a proposal needs and who gave them, as one
 * slot per approval needed. A filled slot names the passkey that approved (its eight character name)
 * and when; an open slot says it is waiting. The line above says it in words: "1 of 2 approvals".
 */

export interface Approval {
  readonly who: string;
  readonly at?: string;
}

export function ApprovalSlots({
  need,
  have,
  testId,
}: {
  readonly need: number;
  readonly have: readonly Approval[];
  readonly testId?: string;
}) {
  const open = Math.max(0, need - have.length);
  const enough = have.length >= need;
  return (
    <div className="ap" data-testid={testId} data-enough={enough ? "" : undefined}>
      <p className="ap-count">
        <b>
          {Math.min(have.length, need)} of {need}
        </b>{" "}
        approvals{enough ? ": enough to carry it out" : `: waiting for ${open} more`}
      </p>
      <ol className="ap-slots">
        {have.map((a) => (
          <li key={a.who} className="ap-slot" data-state="filled">
            <svg className="ap-tick" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
              <path d="M2.2 6.4 4.8 9l5-6" />
            </svg>
            <span className="ap-who">Passkey {a.who}</span>
            {a.at !== undefined && <span className="ap-at">{a.at}</span>}
          </li>
        ))}
        {Array.from({ length: open }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: open slots have nothing else to tell them apart
          <li key={`open-${i}`} className="ap-slot" data-state="open">
            <span className="ap-who">Waiting for an approval</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
