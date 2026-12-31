import { useEffect, useRef } from "react";
import { ease, enter, follow, segment, setVar } from "./frame.js";
import { Key, SectionHead } from "./head.js";
import { MarkNote } from "./marks.js";
import "./statement.css";

/**
 * One sentence that says what Motion Carried is for. The heading comes in from the right, the plain
 * description from the left, and the handwritten note last.
 */
export function Statement() {
  const note = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = note.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--ue", ease(segment(enter(box.top, vh, 0.95, 0.62), 0.2, 1)));
    });
  }, []);
  return (
    <section className="lp-band st" aria-labelledby="st-title">
      <div className="lp-in">
        <SectionHead
          title={
            <span id="st-title">
              A treasury that <Key>shows its work.</Key>
            </span>
          }
          text="Several people approve each payout from their own devices. Each one sees what the chain will do, recomputed from the bytes they sign instead of taken from our server's word, and the books are checked against the chain."
        />
        <div className="st-note" ref={note}>
          <MarkNote>all of it real, scroll on</MarkNote>
        </div>
      </div>
    </section>
  );
}
