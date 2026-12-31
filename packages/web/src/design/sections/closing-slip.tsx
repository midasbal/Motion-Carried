import { type CSSProperties, useEffect, useRef } from "react";
import { Key } from "../marks.js";
import "../card/card.css";
import { CLOSING_LEAD, StartButton, WalkLink } from "./closing-parts.js";
import { clamp01, ease, follow, segment, setVar } from "./frame.js";

/**
 * The slip: the film's dark notched slip, larger, printing the treasury the visitor is about to make,
 * a line at a time, like a receipt from a printer. It uses the film's own slip classes and tokens
 * (`card/card.css`), so it is the same object. Every line says what the create page really lets a
 * person do: its signers are passkeys made on their own devices, the number of approvals a payout
 * needs is theirs to set (the page asks for it, and a 2 of 3 treasury is one of the choices), a daily
 * limit is a field they fill in or switch off, and the whole walk is on the test network and takes
 * about eight minutes (the cost line of the guided walk says the same).
 */
const LINES: readonly { readonly label: string; readonly value: string }[] = [
  { label: "Signers", value: "Your passkeys" },
  { label: "Approvals", value: "You choose, like 2 of 3" },
  { label: "Daily limit", value: "Yours to set" },
  { label: "Network", value: "Test network" },
  { label: "Time", value: "About 8 minutes" },
];

/** The lines, then the button, are written one after another: this many parts in all. */
const PARTS = LINES.length + 1;

const at = (i: number): CSSProperties => ({ "--i": i, "--n": PARTS }) as CSSProperties;

/** How far through the section's arrival the slip feeds out, prints and is torn off (0 to 1). */
const FEED = [0.02, 0.82] as const;
const PRINT = [0.1, 0.9] as const;
const TEAR = [0.86, 1] as const;

export function SlipClosing() {
  const print = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = print.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      // 0 while the printer's top is at the foot of the window, 1 once it has come to about four tenths down.
      const p = clamp01((vh * 0.98 - box.top) / (vh * 0.56));
      setVar(el, "--feed", ease(segment(p, FEED[0], FEED[1])));
      setVar(el, "--rp", segment(p, PRINT[0], PRINT[1]));
      setVar(el, "--tear", ease(segment(p, TEAR[0], TEAR[1])));
    });
  }, []);
  return (
    <div className="cl cl-b">
      <div className="cl-in cl-b-words">
        <h2 className="sh-title cl-title" id="cl-title" data-rise="0">
          Make your <Key shape="swoop">own</Key> treasury.
        </h2>
        <p className="cl-text" data-rise="1">
          {CLOSING_LEAD}
        </p>
      </div>
      <div className="cl-b-print" ref={print}>
        <div className="cl-b-window">
          <section className="rc cl-slip" aria-label="The treasury you would make">
            <div className="slip">
              <header className="slip-head">
                <span>Your treasury</span>
                <span className="slip-corner" data-tone="muted">
                  Not made yet
                </span>
              </header>
              <div className="slip-hair" aria-hidden="true" />
              <dl className="slip-rows">
                {LINES.map((l, i) => (
                  <div className="srow" key={l.label} style={at(i)}>
                    <dt>{l.label}</dt>
                    <dd>
                      <code>{l.value}</code>
                    </dd>
                  </div>
                ))}
              </dl>
              <div className="slip-tear" aria-hidden="true" />
              <div className="cl-b-go" style={at(LINES.length)}>
                <StartButton />
              </div>
              <div className="slip-hair" aria-hidden="true" />
              <p className="slip-fine">
                The button opens the form. Nothing is made until you confirm there.
              </p>
            </div>
          </section>
        </div>
        <div className="cl-b-slot" aria-hidden="true" />
        <p className="cl-b-walk">
          <WalkLink />
        </p>
      </div>
    </div>
  );
}
