import { useState } from "react";
import { createRoot } from "react-dom/client";
import { wearChoices, wornChoices } from "./boot.js";
import {
  choicesLine,
  DEFAULT_CHOICES,
  DESIGN_KEYS,
  DESIGN_OPTIONS,
  type DesignChoices,
  type DesignKey,
} from "./options.js";
import "./switcher.css";

/**
 * The review panel: one row of buttons for each choice (palette, type, wordmark, the hero's field,
 * its entrance and the hand-drawn detail). A press changes the look at once with no reload, and
 * the choice is kept in the address and in storage. "Copy my choices" copies one line naming them
 * with the address that shows them. Shown only on a preview build or with ?design=1 (main.tsx).
 */
function Switcher() {
  const [choices, setChoices] = useState<DesignChoices>(wornChoices);
  const [open, setOpen] = useState(() => window.innerWidth >= 700);
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  const [line, setLine] = useState("");

  function pick(key: DesignKey, id: string): void {
    const next = { ...choices, [key]: id };
    setChoices(next);
    wearChoices(next);
    setCopied("");
  }

  function reset(): void {
    setChoices(DEFAULT_CHOICES);
    wearChoices(DEFAULT_CHOICES);
    setCopied("");
  }

  async function copy(): Promise<void> {
    const text = choicesLine(choices, window.location.origin);
    setLine(text);
    try {
      await navigator.clipboard.writeText(text);
      setCopied("yes");
    } catch {
      // A browser that refuses the clipboard still gets the line to copy by hand, shown below.
      setCopied("no");
    }
  }

  if (!open) {
    return (
      <button type="button" className="ds-toggle" onClick={() => setOpen(true)}>
        Design
      </button>
    );
  }
  return (
    <aside className="ds-panel" aria-label="Design choices, for review">
      <div className="ds-head">
        <strong>Design</strong>
        <span className="ds-sub">for review</span>
        <button
          type="button"
          className="ds-close"
          onClick={() => setOpen(false)}
          aria-label="Hide the panel"
        >
          Hide
        </button>
      </div>
      {DESIGN_KEYS.map((key) => (
        <fieldset className="ds-group" key={key}>
          <legend className="ds-label">{DESIGN_OPTIONS[key].label}</legend>
          <div className="ds-options">
            {DESIGN_OPTIONS[key].options.map((o) => (
              <button
                key={o.id}
                type="button"
                className="ds-option"
                aria-pressed={choices[key] === o.id}
                title={o.idea}
                onClick={() => pick(key, o.id)}
              >
                {o.name}
              </button>
            ))}
          </div>
        </fieldset>
      ))}
      <div className="ds-foot">
        <button type="button" className="ds-copy" onClick={() => void copy()}>
          Copy my choices
        </button>
        <button type="button" className="ds-reset" onClick={reset}>
          Reset
        </button>
        <span className="ds-state" role="status">
          {copied === "yes" ? "Copied." : copied === "no" ? "Copy this line:" : ""}
        </span>
      </div>
      {copied === "no" && (
        <input
          className="ds-line"
          readOnly
          value={line}
          onFocus={(e) => e.currentTarget.select()}
        />
      )}
    </aside>
  );
}

/** Puts the panel on the page, in a root of its own: the app does not know it is there. */
export function mountSwitcher(): void {
  if (document.getElementById("design-switcher")) return;
  const host = document.createElement("div");
  host.id = "design-switcher";
  document.body.appendChild(host);
  createRoot(host).render(<Switcher />);
}
