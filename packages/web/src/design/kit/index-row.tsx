import type { ReactNode } from "react";
import { Link } from "../../router.js";
import { SectionLink } from "../anchor.js";
import "./index-row.css";

/**
 * IndexRow: one line of the ledger's index (index-row.css). A row goes to a sheet of the first page
 * (`sheet`, with its colour and number), to a page of the app (a router link), or to the hosted site
 * (`hosted`, with the outward arrow). `Index` is the list that holds the rows.
 */

export function Index({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return <ul className={className ? `ix ${className}` : "ix"}>{children}</ul>;
}

function Go({ out = false }: { readonly out?: boolean }) {
  return (
    <svg
      className="ix-go"
      data-out={out ? "" : undefined}
      viewBox="0 0 12 12"
      aria-hidden="true"
      focusable="false"
    >
      {out ? (
        <path d="M3.2 8.8 8.8 3.2M4 3.2h4.8V8" />
      ) : (
        <path d="M1.8 6h8.4M6.6 2.4 10.2 6 6.6 9.6" />
      )}
    </svg>
  );
}

type RowProps =
  | {
      readonly sheet: { readonly id: string; readonly n: string; readonly tone: string };
      readonly testId: string;
      readonly children: ReactNode;
    }
  | {
      readonly href: string;
      readonly hosted?: boolean;
      readonly testId: string;
      readonly children: ReactNode;
    };

export function IndexRow(props: RowProps) {
  if ("sheet" in props) {
    const { sheet } = props;
    return (
      <li>
        <SectionLink className="ix-row" id={sheet.id} data-testid={props.testId}>
          <i className="ix-sq" data-tone={sheet.tone} aria-hidden="true" />
          <span className="ix-name">{props.children}</span>
          <span className="ix-dots" aria-hidden="true" />
          <span className="ix-n">{sheet.n}</span>
        </SectionLink>
      </li>
    );
  }
  const inner = (
    <>
      <i className="ix-sq" aria-hidden="true" />
      <span className="ix-name">{props.children}</span>
      <span className="ix-dots" aria-hidden="true" />
      <Go out={props.hosted} />
    </>
  );
  return (
    <li>
      {props.hosted ? (
        <a className="ix-row" href={props.href} data-testid={props.testId}>
          {inner}
        </a>
      ) : (
        <Link className="ix-row" href={props.href} data-testid={props.testId}>
          {inner}
        </Link>
      )}
    </li>
  );
}
