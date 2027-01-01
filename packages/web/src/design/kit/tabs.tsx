import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import "./tabs.css";

/**
 * Tabs (tabs.css): a few views of one thing, one shown at a time, as a segmented row: the books'
 * statement, spending and audit pack; a proposal's sentence and its bytes. The row follows the ARIA
 * tabs pattern: arrow keys move between tabs, Home and End go to the ends, and only the chosen tab is
 * in the tab order. Each tab presses down a pixel like the kit's stamp; the chosen one is filled.
 */

export interface TabItem {
  readonly id: string;
  readonly label: string;
  readonly panel: ReactNode;
}

export function Tabs({
  label,
  tabs,
  initial,
  testId,
}: {
  readonly label: string;
  readonly tabs: readonly TabItem[];
  readonly initial?: string;
  readonly testId?: string;
}) {
  const base = useId();
  const [chosen, setChosen] = useState(initial ?? tabs[0]?.id ?? "");
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (e: KeyboardEvent, i: number) => {
    const last = tabs.length - 1;
    const to =
      e.key === "ArrowRight"
        ? i === last
          ? 0
          : i + 1
        : e.key === "ArrowLeft"
          ? i === 0
            ? last
            : i - 1
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? last
              : -1;
    if (to < 0) return;
    e.preventDefault();
    const t = tabs[to];
    if (t === undefined) return;
    setChosen(t.id);
    refs.current[to]?.focus();
  };
  return (
    <div className="tb" data-testid={testId}>
      <div className="tb-row" role="tablist" aria-label={label}>
        {tabs.map((t, i) => (
          <button
            key={t.id}
            ref={(n) => {
              refs.current[i] = n;
            }}
            type="button"
            role="tab"
            className="tb-tab"
            id={`${base}-${t.id}-tab`}
            aria-selected={chosen === t.id}
            aria-controls={`${base}-${t.id}-panel`}
            tabIndex={chosen === t.id ? 0 : -1}
            onClick={() => setChosen(t.id)}
            onKeyDown={(e) => move(e, i)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tabs.map((t) => (
        <div
          key={t.id}
          role="tabpanel"
          className="tb-panel"
          id={`${base}-${t.id}-panel`}
          aria-labelledby={`${base}-${t.id}-tab`}
          hidden={chosen !== t.id}
        >
          {t.panel}
        </div>
      ))}
    </div>
  );
}
