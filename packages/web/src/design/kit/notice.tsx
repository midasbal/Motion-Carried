import type { ReactNode } from "react";
import "./notice.css";

/**
 * Notice: a state in words (notice.css). `info` for something under way or to know, `success` when a
 * check holds, `warning` when something needs care, `error` when something failed; an error is an
 * alert, the others are polite status. `busy` marks one that is still working.
 */
export type Tone = "info" | "success" | "warning" | "error";

export function Notice({
  tone = "info",
  title,
  busy = false,
  action,
  testId,
  className,
  children,
}: {
  readonly tone?: Tone;
  readonly title?: ReactNode;
  readonly busy?: boolean;
  readonly action?: ReactNode;
  readonly testId?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div
      className={className ? `nt ${className}` : "nt"}
      data-tone={tone}
      data-busy={busy ? "" : undefined}
      role={tone === "error" ? "alert" : "status"}
      data-testid={testId}
    >
      <i className="nt-mark" aria-hidden="true" />
      <div className="nt-body">
        {title !== undefined && <p className="nt-title">{title}</p>}
        {children !== undefined && <div className="nt-text">{children}</div>}
        {action !== undefined && <div className="nt-act">{action}</div>}
      </div>
    </div>
  );
}
