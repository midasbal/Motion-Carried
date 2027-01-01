import type { ReactNode } from "react";
import "./disclosure.css";

/** Disclosure: a quiet summary line that opens to say more (disclosure.css). */
export function Disclosure({
  summary,
  testId,
  className,
  children,
}: {
  readonly summary: ReactNode;
  readonly testId?: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <details className={className ? `dc ${className}` : "dc"} data-testid={testId}>
      <summary>
        <i className="dc-sign" aria-hidden="true" />
        {summary}
      </summary>
      <div className="dc-body">{children}</div>
    </details>
  );
}
