import type { ReactNode } from "react";
import { Link } from "../../router.js";
import { Arrow } from "./button.js";
import { Card } from "./card.js";
import "./docs-topic.css";

/**
 * The parts of one docs topic (docs-topic.css): `DocsHead` (the group's label, the title and one plain
 * line), `DocsSection` (a titled part that "On this page" can point at), `DocsRelated` (cards for
 * the topics that go on from here) and `DocsPager` (the topic before and after, at the foot).
 */

export function DocsHead({
  label,
  tone,
  title,
  lead,
}: {
  readonly label: string;
  readonly tone: "blue" | "green" | "amber" | "red";
  readonly title: string;
  readonly lead: ReactNode;
}) {
  return (
    <header className="dh">
      <p className="dh-label">
        <i className="dh-sq" data-tone={tone} aria-hidden="true" />
        {label}
      </p>
      <h1 className="dh-title" id="docs-title" tabIndex={-1}>
        {title}
      </h1>
      <p className="dh-lead">{lead}</p>
    </header>
  );
}

export function DocsSection({
  id,
  title,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="ds" aria-labelledby={`${id}-h`}>
      {/* tabIndex -1: a jump from "On this page" lands here, and a keyboard continues from it. */}
      <h2 className="ds-title" id={id} tabIndex={-1}>
        <span id={`${id}-h`}>{title}</span>
      </h2>
      <div className="ds-body">{children}</div>
    </section>
  );
}

/**
 * A table inside a topic: a scrolling box with its own name, reachable by keyboard so a wide table
 * can be read on a phone without moving the page. Give the table a `caption`.
 */
export function DocsTable({
  label,
  children,
}: {
  /** What the table is, for a screen reader. */
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a scrolling region is a group of its own, not a section
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard
    <div className="ds-table" tabIndex={0} role="region" aria-label={label}>
      {children}
    </div>
  );
}

export interface DocsLinkTarget {
  readonly href: string;
  readonly title: string;
  readonly lead: string;
  readonly group?: string;
}

export function DocsRelated({ items }: { readonly items: readonly DocsLinkTarget[] }) {
  if (items.length === 0) return null;
  return (
    <section className="dr" aria-labelledby="dr-title">
      <h2 className="dr-title" id="dr-title">
        Read next
      </h2>
      <ul className="dr-list">
        {items.map((item) => (
          <Card as="li" key={item.href} className="dr-card">
            <Link href={item.href} className="dr-link">
              {item.group !== undefined && <span className="dr-group">{item.group}</span>}
              <span className="dr-name">{item.title}</span>
              <span className="dr-lead">{item.lead}</span>
              <span className="dr-go" aria-hidden="true">
                <Arrow />
              </span>
            </Link>
          </Card>
        ))}
      </ul>
    </section>
  );
}

export function DocsPager({
  prev,
  next,
}: {
  readonly prev: DocsLinkTarget | undefined;
  readonly next: DocsLinkTarget | undefined;
}) {
  return (
    <nav className="dp" aria-label="Previous and next topic">
      {prev ? (
        <Link href={prev.href} className="dp-link" rel="prev">
          <span className="dp-way">Previous</span>
          <span className="dp-name">{prev.title}</span>
        </Link>
      ) : (
        <span />
      )}
      {next ? (
        <Link href={next.href} className="dp-link" data-way="next" rel="next">
          <span className="dp-way">Next</span>
          <span className="dp-name">{next.title}</span>
        </Link>
      ) : (
        <span />
      )}
    </nav>
  );
}
