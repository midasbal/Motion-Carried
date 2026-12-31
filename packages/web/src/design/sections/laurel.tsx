import { useEffect, useRef } from "react";
import { useGuide } from "../../pages/guide.js";
import { Link } from "../../router.js";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { follow, setVar } from "./frame.js";
import "./laurel.css";

const N = 30;
const R = 330;

/** One ring of leaves: each a thin lens with a vein, set at an angle to the circle like a laurel wreath. */
function Ring({
  count,
  radius,
  scale,
  shift,
}: {
  count: number;
  radius: number;
  scale: number;
  shift: number;
}) {
  return (
    <g className="lr-ring">
      <circle r={radius} />
      {Array.from({ length: count }, (_, k) => {
        const a = (360 / count) * k + shift;
        const side = k % 2 === 0 ? 1 : -1;
        return (
          <g
            key={a}
            transform={`rotate(${a.toFixed(2)}) translate(0 ${-radius}) rotate(${side * 34}) scale(${scale})`}
          >
            <path d="M0 0 C 8 -16, 8 -42, 0 -64 C -8 -42, -8 -16, 0 0 Z" />
            <path d="M0 -4 L 0 -52" />
          </g>
        );
      })}
    </g>
  );
}

/**
 * The closing call to action: a large calm heading inside a ring of fine hairline leaves that drifts
 * with the scroll (turns a little one way as the section comes up, back as it goes), one button.
 */
export function Closing() {
  const sec = useRef<HTMLDivElement>(null);
  const guide = useGuide();
  useEffect(() => {
    const el = sec.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      // 0 as the section enters at the bottom, 1 as it leaves at the top.
      setVar(el, "--cta", 1 - (box.top + box.height) / (vh + box.height));
    });
  }, []);
  return (
    <Sheet n="09" name="Make your own" tone="blue" className="sheet-lr" labelledBy="lr-title">
      <div className="lr" ref={sec}>
        <div className="lr-wreath" aria-hidden="true">
          <svg viewBox="-400 -400 800 800" focusable="false" role="presentation">
            <g className="lr-turn-a">
              <Ring count={N} radius={R} scale={1} shift={0} />
            </g>
            <g className="lr-turn-b">
              <Ring count={22} radius={R - 66} scale={0.62} shift={8} />
            </g>
          </svg>
        </div>
        <div className="lr-in">
          <h2 className="lr-title" id="lr-title" data-rise="0">
            Make your <Key shape="swoop">own</Key> treasury.
          </h2>
          <p className="lr-text" data-rise="1">
            Create a smart treasury with passkey signers from your browser, on the test network, and
            have its first payout checked on every signer's device.
          </p>
          <p className="lr-action" data-rise="2">
            <Link className="pill" href="/create" onClick={() => guide.start("own")}>
              Make your own <span className="pill-arrow">&rarr;</span>
            </Link>
            <Note aim="ul" className="lr-note">
              about 8 minutes, test network
            </Note>
          </p>
        </div>
      </div>
    </Sheet>
  );
}
