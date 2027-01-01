import type { HTMLAttributes, ReactNode } from "react";
import "../cards.css";

/**
 * Card: the kit's card (cards.css): a darker paper, an ink edge and a hard plate in the section's
 * colour that steps out on a hover or a focus inside. `as` names the element it is.
 */
export function Card({
  as: Tag = "div",
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLElement> & {
  readonly as?: "div" | "section" | "article" | "li" | "form" | "aside";
  readonly children: ReactNode;
}) {
  return (
    <Tag className={className ? `pcard ${className}` : "pcard"} {...rest}>
      {children}
    </Tag>
  );
}
