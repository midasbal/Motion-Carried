import { useEffect, useRef } from "react";
import { REFERENCE_TREASURY } from "../../data/reference.js";
import { useGuide } from "../../pages/guide.js";
import { Link } from "../../router.js";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { DIGEST, shorten, TREASURY } from "./facts.js";
import { animate, ease, follow, segment, setVar } from "./frame.js";
import { FLOW } from "./how-flow.js";
import "./closing.css";

/**
 * The close: the last page of the minutes. "Motion carried" is what a meeting's minutes record when a
 * vote passes, so the page ends on that moment, built from the reference payout's own record. A seal
 * (a ring of the record's values set along a circle, and a stamp in the middle), the foot of the
 * minutes (the two passkeys that approved, each on a signature line, and a third line left blank),
 * and the way in. Every value comes from `facts.ts` through the figures of "How it works".
 */

/** The seal's centre and the radius its ring of type is set on, in the drawing's own units. */
const C = 200;
const TYPE_R = 166;
const RING_PATH = `M${C} ${C} m0 ${-TYPE_R} a${TYPE_R} ${TYPE_R} 0 1 1 0 ${2 * TYPE_R} a${TYPE_R} ${TYPE_R} 0 1 1 0 ${-2 * TYPE_R}`;

/** What the ring says, in the record's order: the payout, its rule, where it ran, and on what. */
const RING_ITEMS: readonly string[] = [
  shorten(FLOW.id, 8, 8),
  `${FLOW.needed} OF ${FLOW.signers} PASSKEYS`,
  `LEDGER ${FLOW.executedLedger}`,
  "TEST NETWORK",
  `TREASURY ${shorten(TREASURY, 8, 5)}`,
  `DIGEST ${shorten(DIGEST, 8, 8)}`,
];
/** Joined by a bullet between non-breaking spaces, which a drawing keeps (it drops an ordinary space at the end of a line of text). */
const JOIN = "\u00a0\u2022\u00a0";
const RING_TEXT = `${RING_ITEMS.join(JOIN)}${JOIN}`;

/** A passkey's eight character name, as the record writes it: the word "passkey", then the name. */
const nameOf = (who: string): string => who.replace(/^passkey\s+/, "");

/** How far through the section's arrival each part of the close is written (0 to 1 of the whole). */
const RING = [0.1, 0.48] as const;
const SIGN_A = [0.48, 0.64] as const;
const SIGN_B = [0.64, 0.8] as const;
const STAMP = [0.82, 0.97] as const;

/** Degrees a second the ring turns once it is written: very slowly. */
const SPIN_RATE = 2.2;

function Seal() {
  return (
    <svg
      className="cl-seal"
      viewBox="0 0 400 400"
      role="img"
      aria-label={`A seal that reads: motion carried. Proposal ${shorten(FLOW.id, 8, 8)}, ${FLOW.needed} of ${FLOW.signers} passkeys, ledger ${FLOW.executedLedger}, test network.`}
    >
      <defs>
        <path id="cl-ring-path" d={RING_PATH} />
        <mask id="cl-ring-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="400" height="400">
          <circle
            className="cl-reveal"
            cx={C}
            cy={C}
            r={TYPE_R}
            pathLength="1"
            transform={`rotate(-90 ${C} ${C})`}
          />
        </mask>
      </defs>
      <circle className="cl-rim" cx={C} cy={C} r="192" />
      <circle className="cl-rim cl-rim-fine" cx={C} cy={C} r="146" />
      <g className="cl-turn">
        <g mask="url(#cl-ring-mask)">
          <text className="cl-ring">
            <textPath
              href="#cl-ring-path"
              textLength={(2 * Math.PI * TYPE_R).toFixed(1)}
              lengthAdjust="spacing"
            >
              {RING_TEXT}
            </textPath>
          </text>
        </g>
      </g>
      <g className="cl-stamp">
        <circle className="cl-stamp-ring" cx={C} cy={C} r="124" />
        <circle className="cl-stamp-ring cl-stamp-fine" cx={C} cy={C} r="115" />
        {/* Each line is nudged by half the space its letter spacing leaves after its last letter, so it is centred on the stamp. */}
        <text className="cl-stamp-top" x={C + 2.7} y="130" textAnchor="middle">
          MOTION
        </text>
        <text className="cl-stamp-word" x={C + 1.2} y="222" textAnchor="middle">
          CARRIED
        </text>
        <path className="cl-stamp-rule" d="M142 242 H258" />
        <text className="cl-stamp-ledger" x={C + 1} y="268" textAnchor="middle">
          LEDGER {FLOW.executedLedger}
        </text>
      </g>
    </svg>
  );
}

/** One signature line: the passkey's name written by hand in the note's colour, and what it did, under it. */
function Signature({ which, who, ledger }: { which: "a" | "b"; who: string; ledger: number }) {
  const mask = `cl-sig-mask-${which}`;
  return (
    <li className="cl-sign" data-which={which}>
      <svg className="cl-sig" viewBox="0 0 320 64" aria-hidden="true" focusable="false">
        <defs>
          <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="320" height="64">
            <rect className="cl-wipe" x="0" y="0" width="320" height="64" />
          </mask>
        </defs>
        <g mask={`url(#${mask})`}>
          <text className="cl-hand" x="10" y="40">
            {nameOf(who)}
          </text>
          <path
            className="cl-flourish"
            d="M12 52 C 60 46, 104 50, 158 43 S 206 38, 228 33"
            pathLength="1"
          />
        </g>
        <path className="cl-line" d="M0 56 H320" />
      </svg>
      <p className="cl-cap">
        <span className="sr-only">passkey {nameOf(who)}, </span>approved, ledger {ledger}
      </p>
    </li>
  );
}

/** The third line of the foot of the minutes: left blank, because two of three was enough. */
function Blank() {
  return (
    <li className="cl-sign cl-blank">
      <svg className="cl-sig" viewBox="0 0 320 64" aria-hidden="true" focusable="false">
        <path className="cl-line" d="M0 56 H320" />
      </svg>
      <p className="cl-cap">not needed</p>
    </li>
  );
}

/**
 * The closing call to action. The seal's ring writes itself around the circle as the section comes up,
 * then the two signatures write along their lines one after the other, and the stamp presses down
 * last; all of it is one function of the card's place in the window (`--ring`, `--sg1`, `--sg2`,
 * `--stamp`), so it runs backwards on the way up. Once the ring is written it turns very slowly,
 * only while it is on screen. With reduced motion the seal is shown whole and still.
 */
export function Closing() {
  const minutes = useRef<HTMLDivElement>(null);
  const guide = useGuide();
  useEffect(() => {
    const card = minutes.current;
    if (!card) return;
    let written = false;
    let spin = 0;
    const stopFollow = follow(card, (box, vh) => {
      // 0 as the card's top reaches four fifths of the way down the window, 1 a little above the middle:
      // the card rests higher than that, so the page is always written by the time it stands still.
      const p = Math.min(1, Math.max(0, (vh * 0.78 - box.top) / (vh * 0.44)));
      setVar(card, "--ring", ease(segment(p, RING[0], RING[1])));
      setVar(card, "--sg1", ease(segment(p, SIGN_A[0], SIGN_A[1])));
      setVar(card, "--sg2", ease(segment(p, SIGN_B[0], SIGN_B[1])));
      setVar(card, "--stamp", ease(segment(p, STAMP[0], STAMP[1])));
      written = p >= RING[1];
    });
    const stopTick = animate(card, (_now, dt) => {
      if (!written) return;
      spin = (spin + (dt / 1000) * SPIN_RATE) % 360;
      setVar(card, "--spin", `${spin.toFixed(3)}deg`);
    });
    return () => {
      stopFollow();
      stopTick();
    };
  }, []);
  return (
    <Sheet n="10" name="Make your own" tone="blue" className="sheet-cl" labelledBy="cl-title">
      <div className="cl">
        <div className="cl-minutes pcard" ref={minutes} data-rise="2">
          <Seal />
          <div className="cl-side">
            <p className="cl-motion-label">The motion</p>
            <p className="cl-motion">{FLOW.sentence}</p>
            <ul className="cl-foot" aria-label="The foot of the minutes">
              {FLOW.approvals.map((a, i) => (
                <Signature key={a.who} which={i === 0 ? "a" : "b"} who={a.who} ledger={a.ledger} />
              ))}
              <Blank />
            </ul>
          </div>
        </div>
        <div className="cl-in">
          <h2 className="sh-title cl-title" id="cl-title" data-rise="0">
            Make your <Key shape="swoop">own</Key> treasury.
          </h2>
          <p className="cl-text" data-rise="1">
            Create a smart treasury with passkey signers from your browser, on the test network, and
            have its first payout checked on every signer's device.
          </p>
          <p className="cl-action" data-rise="3">
            <Link className="pill" href="/create" onClick={() => guide.start("own")}>
              Make your own <span className="pill-arrow">&rarr;</span>
            </Link>
            {REFERENCE_TREASURY !== undefined && (
              <Link
                className="link-line cl-walk"
                href="/"
                onClick={() => guide.start("twin")}
                data-testid="closing-walk"
              >
                or walk it read only
              </Link>
            )}
            <Note aim="ul" className="cl-note">
              about 8 minutes, test network
            </Note>
          </p>
        </div>
      </div>
    </Sheet>
  );
}
