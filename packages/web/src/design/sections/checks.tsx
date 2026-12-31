import { useEffect, useRef, useState } from "react";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { DIGEST, PAYOUT, shorten } from "./facts.js";
import { animate, ease, prefersReducedMotion, segment } from "./frame.js";
import { SectionHead } from "./head.js";
import "./checks.css";

interface Check {
  readonly title: string;
  readonly value: string;
  readonly line: string;
}

/** What the device runs on the reference payout, with the record's real values. */
const CHECKS: readonly Check[] = [
  {
    title: "The proposal's id",
    value: shorten(PAYOUT.id, 8, 8),
    line: "Recomputed on your device from the bytes, and it matches the id the pool gave.",
  },
  {
    title: "The digest",
    value: shorten(DIGEST, 8, 8),
    line: "What each passkey signs, rebuilt from the same bytes instead of read from the pool.",
  },
  {
    title: "The signatures",
    value: `${PAYOUT.signatures} of ${PAYOUT.signatures}`,
    line: "Two passkey signatures, each checked against that digest.",
  },
  {
    title: "The independent check",
    value: `${PAYOUT.checks} of ${PAYOUT.checks}`,
    line: "A second implementation, in Rust, run here as WebAssembly, agrees on every comparison.",
  },
  {
    title: "The chain",
    value: `ledger ${PAYOUT.executedLedger}`,
    line: "Where the payout was executed, once. The chain, not the pool, is the record.",
  },
];

const N = CHECKS.length;
const STEP_DEG = 360 / N;

/** Cards a second the ring turns at its fastest; it slows toward each card so the front one can be read. */
const RATE = 0.2;

const wrap = (x: number): number => ((x % N) + N) % N;

/**
 * A small ring of five cards turning slowly about its upright axis, the front card crisp and the
 * others receding, their backs showing as they come round. It slows as each card reaches the front,
 * stops on the nearest card while the pointer or keyboard is on it, and the dots under it bring a
 * card to the front. With reduced motion the five cards are laid out flat, one after the other.
 */
export function Checks() {
  const scene = useRef<HTMLDivElement>(null);
  const cards = useRef<(HTMLLIElement | null)[]>([]);
  const state = useRef({ pos: 0, goal: null as number | null, held: false });
  const [front, setFront] = useState(0);
  const [flat, setFlat] = useState(true);

  useEffect(() => {
    const sc = scene.current;
    if (!sc || prefersReducedMotion()) return;
    setFlat(false);
    const s = state.current;
    let shown = 0;
    const hold = (on: boolean) => (): void => {
      s.held = on;
      if (on) s.goal = Math.round(s.pos);
      else s.goal = null;
    };
    const enter = hold(true);
    const leave = hold(false);
    sc.addEventListener("pointerenter", enter);
    sc.addEventListener("pointerleave", leave);
    sc.addEventListener("focusin", enter);
    sc.addEventListener("focusout", leave);
    const place = (): void => {
      cards.current.forEach((c, i) => {
        if (!c) return;
        // Signed turns away from the front, in degrees, brought to -180..180.
        let d = (i - s.pos) * STEP_DEG;
        d = ((((d + 180) % 360) + 360) % 360) - 180;
        const facing = Math.max(0, Math.cos((d * Math.PI) / 180));
        c.style.transform = `rotateY(${d.toFixed(2)}deg) translateZ(var(--ck-r))`;
        // Opacity goes on the faces, not on the card: an opacity on the card would flatten its 3D.
        c.style.setProperty("--o", (0.62 + 0.38 * facing).toFixed(3));
        c.style.zIndex = String(Math.round(facing * 10));
      });
    };
    place();
    const stop = animate(sc, (_now, dt) => {
      const secs = Math.min(dt, 64) / 1000;
      if (s.goal !== null) {
        // Settle on a card (the nearest one while held, the one a dot asked for otherwise).
        const toGo = s.goal - s.pos;
        s.pos += toGo * Math.min(1, secs * 5);
        if (Math.abs(toGo) < 0.001) {
          s.pos = s.goal;
          if (!s.held) s.goal = null;
        }
      } else {
        const frac = s.pos - Math.floor(s.pos);
        // Quick between cards, slow through each one.
        const slow = 0.22 + 0.78 * ease(segment(Math.min(frac, 1 - frac), 0, 0.3));
        s.pos += RATE * slow * 2.4 * secs;
      }
      if (s.pos >= N) s.pos -= N;
      if (s.pos < 0) s.pos += N;
      place();
      const f = Math.round(wrap(s.pos)) % N;
      if (f !== shown) {
        shown = f;
        setFront(f);
      }
    });
    return () => {
      stop();
      sc.removeEventListener("pointerenter", enter);
      sc.removeEventListener("pointerleave", leave);
      sc.removeEventListener("focusin", enter);
      sc.removeEventListener("focusout", leave);
      for (const c of cards.current) if (c) c.removeAttribute("style");
    };
  }, []);

  const bring = (i: number): void => {
    const s = state.current;
    // The shorter way round.
    const base = Math.round(s.pos);
    let d = i - wrap(base);
    if (d > N / 2) d -= N;
    if (d < -N / 2) d += N;
    s.goal = base + d;
    setFront(i);
  };

  return (
    <Sheet n="03" name="The checks" tone="amber" className="sheet-ck" labelledBy="ck-title">
      <div className={`ck-layout${flat ? " ck-is-flat" : ""}`}>
        <div className="ck-text">
          <SectionHead
            stacked
            title={
              <span id="ck-title">
                Your own device does the <Key shape="loop">checking.</Key>
              </span>
            }
            text="Five checks it runs on the reference payout before anyone signs, with the real values. Hover to hold the stack."
          />
          <div className="ck-foot">
            <p className="ck-caption" aria-live="polite">
              <strong>{CHECKS[front]?.title}.</strong> The reference payout, recorded.
            </p>
            <div className="ck-dots">
              {CHECKS.map((c, i) => (
                <button
                  key={c.title}
                  type="button"
                  className="ck-dot"
                  aria-label={`Show check ${i + 1}: ${c.title}`}
                  aria-current={i === front ? "true" : undefined}
                  onClick={() => bring(i)}
                />
              ))}
            </div>
          </div>
          <Note aim="ur" className="ck-note">
            computed from the bytes
          </Note>
        </div>
        <div className={`ck-scene${flat ? " ck-flat" : ""}`} ref={scene}>
          <ol className="ck-ring">
            {CHECKS.map((c, i) => (
              <li
                className="ck-card"
                key={c.title}
                ref={(n) => {
                  cards.current[i] = n;
                }}
                aria-hidden={!flat && i !== front ? true : undefined}
              >
                <div className="ck-face ck-front">
                  <p className="ck-n">
                    {i + 1} of {N}
                  </p>
                  <h3 className="ck-title">{c.title}</h3>
                  <p className="ck-value">{c.value}</p>
                  <p className="ck-line">{c.line}</p>
                </div>
                <div className="ck-face ck-back" aria-hidden="true">
                  <span>Motion Carried</span>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Sheet>
  );
}
