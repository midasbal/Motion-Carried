import type { ReactNode } from "react";
import "./stamp.css";

/** Stamp: a word stamped on a card (stamp.css). The context moves `--st` to press it in. */
export function Stamp({
  tone,
  shape = "pill",
  className,
  hidden = false,
  children,
}: {
  readonly tone?: "success" | "critical";
  readonly shape?: "pill" | "box";
  readonly className?: string;
  /** True when the words beside it already say what it says: it is then decoration. */
  readonly hidden?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={className ? `kst ${className}` : "kst"}
      data-tone={tone}
      data-shape={shape === "pill" ? undefined : shape}
      aria-hidden={hidden ? "true" : undefined}
    >
      {children}
    </span>
  );
}
