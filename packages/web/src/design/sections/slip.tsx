import { useEffect, useRef } from "react";
import { ORDER, shorten, TREASURY } from "./facts.js";
import { ease, enter, follow, setVar } from "./frame.js";
import { Key, SectionHead } from "./head.js";
import { hostedPath } from "./links.js";
import "./slip.css";

const W = 400;
const H = 600;
const R = 18;
const NOTCH = 13;
const TEAR = [250, 430] as const;

/** The slip's outline: a rounded rectangle with a semicircle bitten out of each side edge at each tear line. */
function outline(): string {
  const [a, b] = TEAR;
  return [
    `M${R} 0H${W - R}A${R} ${R} 0 0 1 ${W} ${R}`,
    `V${a - NOTCH}A${NOTCH} ${NOTCH} 0 0 0 ${W} ${a + NOTCH}`,
    `V${b - NOTCH}A${NOTCH} ${NOTCH} 0 0 0 ${W} ${b + NOTCH}`,
    `V${H - R}A${R} ${R} 0 0 1 ${W - R} ${H}H${R}A${R} ${R} 0 0 1 0 ${H - R}`,
    `V${b + NOTCH}A${NOTCH} ${NOTCH} 0 0 0 0 ${b - NOTCH}`,
    `V${a + NOTCH}A${NOTCH} ${NOTCH} 0 0 0 0 ${a - NOTCH}`,
    `V${R}A${R} ${R} 0 0 1 ${R} 0Z`,
  ].join("");
}

/**
 * The reference treasury's standing order as a slip. It arrives turned in perspective, its right
 * edge receding, and straightens as the section crosses the window; scrolled back it turns away
 * again. With reduced motion it is straight. Every figure is the record's (`facts.ts`).
 */
export function Slip() {
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--tilt", ease(enter(box.top + box.height * 0.3, vh, 1.0, 0.5)));
    });
  }, []);
  const d = outline();
  return (
    <section className="lp-band sl" aria-labelledby="sl-title">
      <div className="lp-in sl-grid">
        <div className="sl-words">
          <SectionHead
            label="Standing orders"
            title={
              <span id="sl-title">
                Paid by the <Key>chain itself.</Key>
              </span>
            }
            text="A standing order lets the chain pay one amount to one payee, no more than once in a period, with no signature needed. This is the reference treasury's, and what it has paid."
          />
          <p className="sl-link">
            <a className="link-line" href={hostedPath(`/treasury/${TREASURY}`)}>
              Open the reference treasury
            </a>
          </p>
        </div>
        <div className="sl-stage" ref={stage}>
          <div className="sl-turn">
            <svg
              className="sl-plate"
              viewBox={`0 0 ${W} ${H}`}
              aria-hidden="true"
              focusable="false"
            >
              <path d={d} />
            </svg>
            <article className="sl-slip" aria-label={`Standing order, rule ${ORDER.rule}`}>
              <svg
                className="sl-shape"
                viewBox={`0 0 ${W} ${H}`}
                aria-hidden="true"
                focusable="false"
              >
                <path d={d} />
              </svg>
              <header className="sl-head">
                <span>Standing order</span>
                <span>
                  Rule {ORDER.rule}, {ORDER.name}
                </span>
              </header>
              <dl className="sl-rows">
                <div>
                  <dt>Pays exactly</dt>
                  <dd>
                    {ORDER.amount} {ORDER.asset}
                  </dd>
                </div>
                <div>
                  <dt>To</dt>
                  <dd>{shorten(ORDER.payee, 8, 5)}</dd>
                </div>
                <div>
                  <dt>At most once every</dt>
                  <dd>{ORDER.everySeconds} seconds</dd>
                </div>
              </dl>
              <div className="sl-figure">
                <p className="sl-label">Payments sent</p>
                <p className="sl-big">
                  {ORDER.sent.length}
                  <span> of {ORDER.allowed}</span>
                </p>
              </div>
              <p className="sl-fine">
                The chain itself paid it, whoever pressed send. No signature was asked for.
              </p>
            </article>
          </div>
        </div>
      </div>
    </section>
  );
}
