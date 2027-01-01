import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "../../router.js";
import { Button } from "./button.js";
import "./docs-frame.css";

/**
 * DocsFrame (docs-frame.css): the frame of the docs, on the landing's container. A fixed index on the
 * left in the foot's ledger language (groups, each topic a row with its colour, a dotted leader and
 * its number, the current one marked in the accent), the reading column in the middle and, on a wide
 * window, "On this page" on the right marking the part being read. On a phone the index opens from a
 * button: focus moves into it, Escape and Close shut it and focus goes back to the button.
 */

export interface DocsIndexGroup {
  readonly id: string;
  readonly name: string;
  readonly tone: "blue" | "green" | "amber" | "red";
  readonly items: readonly { readonly href: string; readonly label: string }[];
  /** A group of one topic lists no numbers. */
  readonly numbered?: boolean;
}

export interface DocsPart {
  readonly id: string;
  readonly title: string;
}

const FOCUSABLE = 'a[href], button:not([disabled]), [tabindex="0"]';

function DocsIndex({
  groups,
  current,
  onClose,
}: {
  readonly groups: readonly DocsIndexGroup[];
  readonly current: string;
  readonly onClose?: () => void;
}) {
  const nav = useRef<HTMLElement>(null);
  // The index is taller than a laptop window: the row of the topic shown is brought into view inside it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run again when the topic changes
  useEffect(() => {
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [current]);
  return (
    <nav className="dx" aria-label="Docs topics" ref={nav}>
      {groups.map((g) => (
        <section key={g.id} className="dx-group" aria-labelledby={`dx-${g.id}`}>
          <h2 className="dx-name" id={`dx-${g.id}`}>
            <i className="dx-sq" data-tone={g.tone} aria-hidden="true" />
            {g.name}
          </h2>
          <ul className="dx-list">
            {g.items.map((item, i) => (
              <li key={item.href}>
                <Link
                  href={item.href}
                  className="dx-row"
                  aria-current={item.href === current ? "page" : undefined}
                  onClick={onClose}
                >
                  <i className="dx-mark" aria-hidden="true" />
                  <span className="dx-label">{item.label}</span>
                  {g.numbered !== false && (
                    <>
                      <span className="dx-dots" aria-hidden="true" />
                      <span className="dx-n" aria-hidden="true">
                        {String(i + 1).padStart(2, "0")}
                      </span>
                    </>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </nav>
  );
}

/** The ids of the parts, in order, and the one being read: the last whose top has passed a line under the header. */
function useReading(parts: readonly DocsPart[]): string | undefined {
  const [now, setNow] = useState<string | undefined>(parts[0]?.id);
  useEffect(() => {
    setNow(parts[0]?.id);
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const line = window.innerHeight * 0.3;
      let found = parts[0]?.id;
      for (const p of parts) {
        const el = document.getElementById(p.id);
        if (el && el.getBoundingClientRect().top <= line) found = p.id;
      }
      // At the very bottom the last part counts as read even when it is too short to reach the line.
      const doc = document.documentElement;
      if (window.innerHeight + window.scrollY >= doc.scrollHeight - 2 && parts.length > 0)
        found = parts[parts.length - 1]?.id;
      setNow(found);
    };
    const onScroll = (): void => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    measure();
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame !== 0) cancelAnimationFrame(frame);
    };
    // The parts are new with each topic, so a new topic starts again from its first part.
  }, [parts]);
  return now;
}

function OnThisPage({
  parts,
  now,
  where,
}: {
  readonly parts: readonly DocsPart[];
  readonly now: string | undefined;
  readonly where: "side" | "fold";
}) {
  if (parts.length < 2) return null;
  const list = (
    <ol className="dt-list">
      {parts.map((p) => (
        <li key={p.id}>
          <a
            className="dt-row"
            href={`#${p.id}`}
            aria-current={p.id === now ? "location" : undefined}
            onClick={(e) => {
              const el = document.getElementById(p.id);
              if (!el) return;
              e.preventDefault();
              el.scrollIntoView({ block: "start" });
              el.focus({ preventScroll: true });
              history.replaceState(null, "", `#${p.id}`);
            }}
          >
            {p.title}
          </a>
        </li>
      ))}
    </ol>
  );
  if (where === "fold")
    return (
      <details className="dt dt-fold">
        <summary>On this page</summary>
        <nav aria-label="On this page, folded">{list}</nav>
      </details>
    );
  return (
    <nav className="dt dt-side" aria-label="On this page">
      <p className="dt-title">On this page</p>
      {list}
    </nav>
  );
}

export function DocsFrame({
  groups,
  current,
  topicKey,
  parts,
  state,
  testId,
  embedded = false,
  children,
}: {
  /** True inside another page (the kit page): the frame is then a plain box, not the page's main. */
  readonly embedded?: boolean;
  readonly state?: string;
  readonly testId?: string;
  readonly groups: readonly DocsIndexGroup[];
  /** The address of the topic shown. */
  readonly current: string;
  readonly topicKey: string;
  readonly parts: readonly DocsPart[];
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const reading = useReading(parts);
  const Root = embedded ? "div" : "main";

  const close = useCallback((): void => {
    setOpen(false);
    menuButton.current?.focus();
  }, []);
  // A link in the index was followed: the page changes, so the menu only shuts (focus belongs to the new page).
  const followed = (): void => setOpen(false);

  useEffect(() => {
    if (!open) return;
    const first = panel.current?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== "Tab") return;
      const items = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      const a = items[0];
      const z = items[items.length - 1];
      if (!a || !z) return;
      if (e.shiftKey && document.activeElement === a) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close]);

  // Moving to another topic shuts the menu.
  // biome-ignore lint/correctness/useExhaustiveDependencies: shut on a change of topic
  useEffect(() => setOpen(false), [current]);

  return (
    <Root
      className="dl"
      data-menu={open ? "open" : undefined}
      data-topic={topicKey}
      data-state={state}
      data-testid={testId}
    >
      <div className="dl-bar">
        <Button
          ref={menuButton}
          press="line"
          size="s"
          aria-expanded={open}
          aria-controls="dl-panel"
          onClick={() => setOpen(true)}
          data-testid="docs-menu"
        >
          Docs menu
        </Button>
      </div>
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: the role and aria-modal go together, only while the phone menu is open */}
      <div
        className="dl-panel"
        id="dl-panel"
        ref={panel}
        role={open ? "dialog" : undefined}
        aria-modal={open ? "true" : undefined}
        aria-label={open ? "Docs topics" : undefined}
      >
        <div className="dl-panel-bar">
          <Button press="line" size="s" onClick={close} data-testid="docs-menu-close">
            Close
          </Button>
        </div>
        <DocsIndex groups={groups} current={current} onClose={followed} />
      </div>
      {open && <div className="dl-scrim" aria-hidden="true" onClick={close} />}
      <div className="dl-main">
        <OnThisPage parts={parts} now={reading} where="fold" />
        {children}
      </div>
      <aside className="dl-side">
        <OnThisPage parts={parts} now={reading} where="side" />
      </aside>
    </Root>
  );
}
