import {
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
  type Ref,
  useId,
} from "react";
import { Link } from "../../router.js";
import "../press.css";
import "./button.css";

/**
 * The kit's button: the stamp on its plate (button.css; press.ts moves it). `solid` is the one main
 * action of a place, `line` a secondary one. A `ButtonLink` is the same stamp as a link: inside the app
 * it is a router link, and with `hosted` a plain link to the hosted site.
 */
export type Press = "solid" | "line";
export type Size = "s" | "m" | "l";

/** The arrow a button may end with: forward, or out to another site. */
export function Arrow({ out = false }: { readonly out?: boolean }) {
  return (
    <svg className="kb-arrow" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      {out ? (
        <path d="M3.2 8.8 8.8 3.2M4 3.2h4.8V8" />
      ) : (
        <path d="M1.8 6h8.4M6.6 2.4 10.2 6 6.6 9.6" />
      )}
    </svg>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly ref?: Ref<HTMLButtonElement>;
  readonly press?: Press;
  readonly size?: Size;
  /**
   * Why the button is disabled, in one short line. It sits under the button, never beside it, and
   * shows only while the button is disabled; the button points at it for a screen reader.
   */
  readonly reason?: string;
  readonly children: ReactNode;
};

export function Button({
  press = "solid",
  size = "m",
  className,
  type = "button",
  reason,
  children,
  ...rest
}: ButtonProps) {
  const why = useId();
  const showReason = reason !== undefined && rest.disabled === true;
  const button = (
    <button
      type={type}
      className={className ? `kb ${className}` : "kb"}
      data-press={press}
      data-size={size === "m" ? undefined : size}
      {...(showReason ? { "aria-describedby": why } : {})}
      {...rest}
    >
      {children}
    </button>
  );
  if (!showReason) return button;
  return (
    <span className="kb-reasoned">
      {button}
      <span className="kb-why" id={why}>
        {reason}
      </span>
    </span>
  );
}

type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & {
  readonly href: string;
  readonly press?: Press;
  readonly size?: Size;
  readonly hosted?: boolean;
  readonly children: ReactNode;
};

export function ButtonLink({
  press = "solid",
  size = "m",
  hosted = false,
  className,
  href,
  children,
  ...rest
}: LinkProps) {
  const props = {
    className: className ? `kb ${className}` : "kb",
    "data-press": press,
    "data-size": size === "m" ? undefined : size,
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
