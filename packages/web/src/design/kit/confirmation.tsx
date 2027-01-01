import type { ReactNode } from "react";
import { Notice, type Tone } from "./notice.js";
import "./confirmation.css";

/**
 * Confirmation (confirmation.css): the result of an action, said in place, right under the control
 * that started it. It is a Notice that arrives: what happened as its title, and a line that starts
 * "Next:" with what to do now (a link or a button may follow). It stays until the next action
 * replaces it. A result that lands after the person has moved on is also sent as a Toast.
 */
export function Confirmation({
  tone,
  title,
  next,
  action,
  testId,
  children,
}: {
  readonly tone: Tone;
  /** What just happened. */
  readonly title: ReactNode;
  /** What to do now, without the word "Next". */
  readonly next?: ReactNode;
  readonly action?: ReactNode;
  readonly testId?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className="cf">
      <Notice tone={tone} title={title} action={action} testId={testId}>
        {children}
        {next !== undefined && (
          <p className="cf-next">
            <span className="cf-next-word">Next:</span> {next}
          </p>
        )}
      </Notice>
    </div>
  );
}
