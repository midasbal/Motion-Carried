import { useEffect, useRef, useState } from "react";
import { Underline as Key, Note, SectionHead, Sheet } from "../kit/index.js";
import { DIGEST, PAYOUT, shorten } from "./facts.js";
import { animate, prefersReducedMotion } from "./frame.js";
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
    line: "Your device works the id out again from the raw data. It matches the id our server gave.",
  },
  {
    title: "The fingerprint",
    value: shorten(DIGEST, 8, 8),
    line: "The code each passkey signs. Your device rebuilds it instead of trusting our server.",
  },
  {
    title: "The signatures",
    value: `${PAYOUT.signatures} of ${PAYOUT.signatures}`,
    line: "Both passkey signatures are checked against that fingerprint.",
  },
  {
    title: "A second opinion",
    value: `${PAYOUT.checks} of ${PAYOUT.checks}`,
    line: "A separate program, built on its own, checks the same data and agrees on every point.",
  },
  {
    title: "Stellar's record",
    value: `ledger ${PAYOUT.executedLedger}`,
    line: "Where the payout was paid, once. Stellar's record is the truth, not our server.",
  },
];

const N = CHECKS.length;
const STEP_DEG = 360 / N;

/**
 * The turn is a weighted one: a spring with a little mass. The ring rests on a card for `DWELL`
 * seconds, then swings to the next one, gathering speed and settling onto it with a trace of
 * overshoot, as a heavy dial would. `STIFF` is the spring's stiffness, `DAMP` how much of the way to
 * critical damping it has (a little under it, so it settles with that trace).
 */
const DWELL = 2.4;
const STIFF = 30;
const DAMP = 0.8;

const wrap = (x: number): number => ((x % N) + N) % N;

/**
 * A small ring of five cards turning about its upright axis, the front card crisp and the others
 * receding, their backs showing as they come round. It makes one round by itself, resting on each card
 * in turn (then it rests on the first, still, until a dot or the pointer asks), and swings to the
 * next like a weighted dial, holds on the nearest card while the pointer or keyboard is on it, and
 * the dots under it bring a card to the front. With reduced motion the five cards are laid out flat,
 * one after the other.
 */
export function Checks() {
  const scene = useRef<HTMLDivElement>(null);
  const cards = useRef<(HTMLLIElement | null)[]>([]);
  // `turns` counts the swings the ring makes by itself: one whole round, then it rests on the first card.
  const state = useRef({ pos: 0, vel: 0, goal: 0, rest: 0, held: false, turns: 0 });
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
      else s.rest = 0;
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
        // A card turned well away is a quiet blank face with only its number: its words would be
        // squashed to a sliver, so they fade out before it turns that far, and back in as it comes round.
        const words = Math.min(1, Math.max(0, (facing - 0.62) / 0.3));
        c.style.setProperty("--w", words.toFixed(3));
        c.style.zIndex = String(Math.round(facing * 10));
      });
    };
    place();
    const stop = animate(sc, (_now, dt) => {
      const secs = Math.min(dt, 64) / 1000;
      // A spring toward the goal card; a dot or the next swing moves the goal.
      const accel = STIFF * (s.goal - s.pos) - 2 * DAMP * Math.sqrt(STIFF) * s.vel;
      s.vel += accel * secs;
      s.pos += s.vel * secs;
      if (Math.abs(s.goal - s.pos) < 0.0006 && Math.abs(s.vel) < 0.004) {
        s.pos = s.goal;
        s.vel = 0;
        s.rest += secs;
        if (!s.held && s.rest >= DWELL && s.turns < N) {
          s.goal += 1;
          s.turns += 1;
          s.rest = 0;
        }
      }
      // Keep the numbers small: a whole turn of the ring changes nothing.
      if (s.pos >= N && s.goal >= N) {
        s.pos -= N;
        s.goal -= N;
      }
      if (s.pos < 0 && s.goal < 0) {
        s.pos += N;
        s.goal += N;
      }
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
    s.rest = 0;
    setFront(i);
  };

  return (
    <Sheet
      n="04"
      name="The checks"
      tone="red"
      className="sheet-ck"
      labelledBy="ck-title"
      id="the-checks"
    >
      <SectionHead
        lead={6}
        title={
          <span id="ck-title">
            Your own device does the <Key shape="loop">checking.</Key>
          </span>
        }
        text="Five checks your device runs on the example payout before anyone signs. Hover to pause the stack."
      />
      <div className={`ck-layout${flat ? " ck-is-flat" : ""}`}>
        <div className="ck-text" data-rise="2">
          <div className="ck-foot">
            <p className="ck-caption" aria-live="polite">
              <strong>{CHECKS[front]?.title}.</strong> The example payout, recorded.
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
            worked out from the raw data
          </Note>
        </div>
        <div className={`ck-scene${flat ? " ck-flat" : ""}`} ref={scene} data-rise="3">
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
                <div className="ck-face ck-front pcard">
                  <p className="ck-n">
                    {i + 1} of {N}
                  </p>
                  <h3 className="ck-title">{c.title}</h3>
                  <p className="ck-value">{c.value}</p>
                  <p className="ck-line">{c.line}</p>
                </div>
                <div className="ck-face ck-back pcard" aria-hidden="true">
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
