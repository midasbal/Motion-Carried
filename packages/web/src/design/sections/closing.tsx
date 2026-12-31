import { useEffect, useRef, useState } from "react";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { startClosingField } from "./closing-field.js";
import { CLOSING_LEAD, StartButton, WalkLink } from "./closing-parts.js";
import { SlipClosing } from "./closing-slip.js";
import "./closing.css";

/**
 * The close: the way in to making a treasury. Two finales were built to be chosen between on the live
 * page, and both share the words and the two ways on (the button to /create, the read-only walk):
 *
 *   "field"  the hero's field of bytes returns across the whole section behind a large headline;
 *   "slip"   the dark slip of the film prints the visitor's future treasury, line by line.
 *
 * `CLOSING_DEFAULT` is the one shown at the normal address; the other is at `?closing=<name>` on the
 * landing. That switch is temporary: it is read here and nowhere else, and goes with the finale that
 * is not chosen.
 */

export type ClosingName = "field" | "slip";
export const CLOSING_DEFAULT: ClosingName = "field";

/** The finale to show: the default, or the one the address asks for. Read only by the landing's close. */
function chosen(): ClosingName {
  if (typeof window === "undefined") return CLOSING_DEFAULT;
  const asked = new URLSearchParams(window.location.search).get("closing");
  return asked === "field" || asked === "slip" ? asked : CLOSING_DEFAULT;
}

/** The field: the hero's bytes, back across the section, with the words in front. */
function FieldClosing() {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const lead = useRef<HTMLParagraphElement>(null);
  const buttons = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const s = stage.current;
    const c = canvas.current;
    if (!s || !c || !title.current || !lead.current || !buttons.current) return;
    const clearOf: HTMLElement[] = [lead.current, buttons.current];
    const note = s.querySelector<HTMLElement>(".cl-note");
    if (note) clearOf.push(note);
    // The field lies across the whole sheet, so the sheet is the stage it is measured against.
    const sheet = s.closest<HTMLElement>(".sheet") ?? s;
    const field = startClosingField({ stage: sheet, canvas: c, clearOf, behind: [title.current] });
    return () => field.destroy();
  }, []);
  return (
    <div className="cl cl-a" ref={stage}>
      <canvas className="cl-field" ref={canvas} />
      <div className="cl-in cl-a-in">
        <h2 className="sh-title cl-title" id="cl-title" data-rise="0" ref={title}>
          Make your <Key shape="swoop">own</Key> treasury.
        </h2>
        <p className="cl-text" data-rise="1" ref={lead}>
          {CLOSING_LEAD}
        </p>
        <div className="cl-action" data-rise="3">
          <span className="cl-buttons" ref={buttons}>
            <StartButton />
            <WalkLink />
          </span>
          <Note aim="ul" className="cl-note">
            about 8 minutes, test network
          </Note>
        </div>
      </div>
    </div>
  );
}

export function Closing() {
  // Chosen once, when the page opens: the address does not change while the landing is open.
  const [which] = useState<ClosingName>(chosen);
  return (
    <Sheet n="10" name="Make your own" tone="blue" className="sheet-cl" labelledBy="cl-title">
      {which === "field" ? <FieldClosing /> : <SlipClosing />}
    </Sheet>
  );
}
