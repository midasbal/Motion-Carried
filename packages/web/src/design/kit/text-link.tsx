import type { AnchorHTMLAttributes, ReactNode } from "react";
import { Link } from "../../router.js";
import "./text-link.css";

/**
 * TextLink: a link in text (text-link.css). Inside the app it is a router link; with `hosted` a plain
 * link to the hosted site. `small` is the one under a button.
 */
export function TextLink({
  href,
  hosted = false,
  small = false,
  className,
  children,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & {
  readonly href: string;
  readonly hosted?: boolean;
  readonly small?: boolean;
  readonly children: ReactNode;
}) {
  const props = {
    className: className ? `kl ${className}` : "kl",
    "data-size": small ? "s" : undefined,
    ...rest,
  };
  return hosted ? (
    <a href={href} {...props}>
      {children}
    </a>
  ) : (
    <Link href={href} {...props}>
      {children}
    </Link>
  );
}
