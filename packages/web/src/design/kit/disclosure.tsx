import type { ReactNode, Ref } from "react";
import "./disclosure.css";

/** Disclosure: a quiet summary line that opens to say more (disclosure.css). */
export function Disclosure({
  summary,
  testId,
  className,
  open = false,
  detailsRef,
  children,
}: {
  /** The element itself, for a page that scrolls to it. */
  readonly detailsRef?: Ref<HTMLDetailsElement>;
  readonly summary: ReactNode;
  readonly testId?: string;
  readonly className?: string;
  /** Starts open, for a link that points into it. */
  readonly open?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <details
      ref={detailsRef}
      className={className ? `dc ${className}` : "dc"}
      data-testid={testId}
      open={open || undefined}
    >
      <summary>
        <i className="dc-sign" aria-hidden="true" />
        {summary}
      </summary>
      <div className="dc-body">{children}</div>
    </details>
  );
}
