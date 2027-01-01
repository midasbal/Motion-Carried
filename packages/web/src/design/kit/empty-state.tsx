import type { ReactNode } from "react";
import "./empty-state.css";

/**
 * EmptyState (empty-state.css): a list with nothing in it, said as what it means and what to do:
 * "No payouts yet" and "Propose the first one". Never a bare "Nothing here".
 */
export function EmptyState({
  title,
  action,
  testId,
  children,
}: {
  readonly title: ReactNode;
  readonly action?: ReactNode;
  readonly testId?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className="es" data-testid={testId}>
      <p className="es-title">{title}</p>
      {children !== undefined && <div className="es-text">{children}</div>}
      {action !== undefined && <div className="es-act">{action}</div>}
    </div>
  );
}
