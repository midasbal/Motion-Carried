import { useEffect, useRef } from "react";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { startClosingField } from "./closing-field.js";
import { CLOSING_LEAD, StartButton, WalkLink } from "./closing-parts.js";
import "./closing.css";

/**
 * The close: the way in to making a treasury. The hero's field of bytes returns across the whole
 * sheet behind a large headline (`closing-field.ts`: the film's own glyph atlas and painter), and in
 * front of it stand one line, the main button to /create, the quiet read-only walk and a note.
 */
export function Closing() {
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
    <Sheet
      n="10"
      name="Make your own"
      tone="blue"
      className="sheet-cl"
      labelledBy="cl-title"
      id="make-your-own"
    >
      <div className="cl" ref={stage}>
        <canvas className="cl-field" ref={canvas} />
        <div className="cl-in">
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
    </Sheet>
  );
}
