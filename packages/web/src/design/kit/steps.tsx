import type { ReactNode } from "react";
import "./steps.css";

/**
 * Steps (steps.css): where a person is in work of several steps, in the guide bar's language: a row
 * of small index squares (done filled in ink, the current one in the accent and a size larger, the
 * rest open), then "Step 3 of 5" with the current step's name, and "Next:" with the one after it.
 * With `list`, every step is also named in order under the squares, for a page that shows the whole
 * route (create, resume). A failed step is marked in the critical colour and named as stopped.
 */

export type StepState = "done" | "now" | "todo" | "failed";

export interface Step {
  readonly label: string;
}

export function Steps({
  steps,
  current,
  failed = false,
  list = false,
  label = "Progress",
  testId,
}: {
  readonly steps: readonly Step[];
  /** The index of the current step; steps.length when all are done. */
  readonly current: number;
  /** The current step stopped. */
  readonly failed?: boolean;
  readonly list?: boolean;
  readonly label?: string;
  readonly testId?: string;
}) {
  const stateOf = (i: number): StepState =>
    i < current ? "done" : i === current ? (failed ? "failed" : "now") : "todo";
  const all = current >= steps.length;
  const now = steps[current];
  const next = steps[current + 1];
  let where: ReactNode;
  if (all) where = <>All {steps.length} steps are done.</>;
  else
    where = (
      <>
        <b>
          Step {current + 1} of {steps.length}
        </b>
        {failed ? ", stopped: " : ": "}
        {now?.label}
      </>
    );
  return (
    <nav className="sp" aria-label={label} data-testid={testId}>
      <ol className="sp-sq" aria-hidden="true">
        {steps.map((s, i) => (
          <li key={s.label} data-state={stateOf(i)} />
        ))}
      </ol>
      <p className="sp-where" aria-live="polite">
        {where}
      </p>
      {!all && next !== undefined && (
        <p className="sp-next">
          <span className="sp-next-word">Next:</span> {next.label}
        </p>
      )}
      {list && (
        <ol className="sp-list">
          {steps.map((s, i) => (
            <li
              key={s.label}
              data-state={stateOf(i)}
              aria-current={i === current ? "step" : undefined}
            >
              <span className="sp-n">{i + 1}</span>
              <span className="sp-l">{s.label}</span>
              <span className="sr-only">
                {
                  { done: ", done", now: ", current step", todo: ", to come", failed: ", stopped" }[
                    stateOf(i)
                  ]
                }
              </span>
            </li>
          ))}
        </ol>
      )}
    </nav>
  );
}
