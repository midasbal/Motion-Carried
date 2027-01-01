import {
  type CSSProperties,
  type MutableRefObject,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { Underline as Key, SectionHead, Sheet, Stamp } from "../kit/index.js";
import { STEPS, shorten } from "./facts.js";
import { clamp01, ease, follow, segment, setVar } from "./frame.js";
import { FLOW, LAYERS, layers, STEP_COUNT, stepAt, weights } from "./how-flow.js";
import "./how.css";

/** The five steps of the reference payout: the words are new copy, every figure in them is the record's. */
const COPY: readonly { readonly title: string; readonly text: string; readonly fact: string }[] = [
  {
    title: "Someone proposes a payout.",
    text: "It says what will happen, in one plain sentence. Change anything in it and it becomes a different proposal.",
    fact: `Opened at ledger ${STEPS[0]?.ledger}`,
  },
  {
    title: "Each signer's device checks it.",
    text: "Before approving, a signer's device rebuilds the payout from its raw data. It compares the result with what our server (the pool) sent. If they differ, it refuses.",
    fact: `First approval at ledger ${STEPS[1]?.ledger}`,
  },
  {
    title: "Two passkeys approve.",
    text: "This payout needs 2 of the 3 passkeys. A passkey is a key that stays on your phone or laptop, unlocked by your face, your finger or your screen lock.",
    fact: `Second approval at ledger ${STEPS[2]?.ledger}`,
  },
  {
    title: "Stellar sends the money.",
    text: `The treasury pays exactly what was approved, once. Its balance drops by ${FLOW.amount} XLM and nothing else.`,
    fact: `Paid at ledger ${STEPS[3]?.ledger}`,
  },
  {
    title: "The books prove it.",
    text: "Start with the opening balance and add every movement. The total matches the balance Stellar reports. The difference is 0.",
    fact: `Checked up to ledger ${STEPS[4]?.ledger}`,
  },
];

/** The word on the card's corner at each step. */
const STATES = ["Proposed", "Checked", "Approved", "Paid", "Proved"] as const;

/** What the arrow's note says at each step: where the step wrote its line, in the words of that line. */
const NOTES = [
  "the plain sentence",
  "rebuilt, then matched",
  "each on its own device",
  "sent once, as approved",
  "difference: 0",
] as const;

/** Reduced motion, or a window too short to hold the pinned stage: a plain list beside the finished card. */
const STATIC_QUERY = "(prefers-reduced-motion: reduce), (max-height: 34rem)";
/** A narrow window: no pinned stage at all; each step is its own block with the card as it stands at that step. */
const PHONE_QUERY = "(max-width: 56rem)";

/** Short forms of the two long hex values, the same way everywhere on the card. */
const brief = (hex: string): string => shorten(hex, 10, 8);

function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", notify);
      return () => list.removeEventListener("change", notify);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** The card's custom properties for the position at the end of step `step` (0 to 4), for a card that does not move. */
function restAt(step: number): CSSProperties {
  const l = layers((step + 0.99) / STEP_COUNT);
  const vars: Record<string, number> = {};
  for (const name of LAYERS) {
    vars[`--on-${name}`] = Math.round(l[name].on);
    vars[`--age-${name}`] = Math.round(l[name].age);
  }
  return vars as CSSProperties;
}

interface CardProps {
  /** A card that does not move, as it stands at the end of this step. */
  readonly rest?: number;
  /** For the one that moves: where its corner words are kept so the scroll can fade them. */
  readonly states?: MutableRefObject<(HTMLSpanElement | null)[]>;
}

/**
 * One proposal, the reference payout: the same card at every step and one height throughout. A part
 * that has not happened yet is a quiet placeholder in true words (`hw-ph`); the step that makes it
 * happen writes the real line over it (`hw-l`), so nothing is ever blank and nothing jumps.
 */
function ProposalCard({ rest, states }: CardProps) {
  return (
    <div
      className="hw pcard"
      data-rest={rest}
      style={rest === undefined ? undefined : restAt(rest)}
    >
      <div className="hw-head">
        <p className="hw-kind">
          Proposal <span>recorded</span>
        </p>
        <p className="hw-state" aria-hidden={rest === undefined ? "true" : undefined}>
          {STATES.map((s, i) => (
            <span
              key={s}
              style={
                rest === undefined ? undefined : ({ "--w": rest === i ? 1 : 0 } as CSSProperties)
              }
              ref={(n) => {
                if (states) states.current[i] = n;
              }}
            >
              {s}
            </span>
          ))}
        </p>
      </div>
      <p className="hw-sentence">{FLOW.sentence}</p>
      <p className="hw-rule">
        Allowed by rule {FLOW.rule}: {FLOW.needed} of {FLOW.signers} passkeys must approve.
      </p>

      <dl className="hw-ids">
        <div className="hw-id">
          <dt>Proposal id</dt>
          <dd>{brief(FLOW.id)}</dd>
          <dd className="hw-swap">
            <span className="hw-ph hw-ph-rebuilt">not checked yet</span>
            <span className="hw-l hw-rebuilt hw-ok">Matches</span>
          </dd>
        </div>
        <div className="hw-id">
          <dt>
            Fingerprint<span className="hw-gloss"> (the digest)</span>
          </dt>
          <dd className="hw-swap">
            <span className="hw-ph hw-ph-rebuilt">rebuilt on each signer's device</span>
            <span className="hw-l hw-rebuilt">{brief(FLOW.digest)}</span>
          </dd>
          <dd className="hw-swap">
            <span className="hw-l hw-rebuilt hw-ok">Matches</span>
          </dd>
        </div>
      </dl>
      <p className="hw-note hw-swap">
        <span className="hw-ph hw-ph-rebuilt">
          Each signer's device will rebuild both from the raw data and compare them with the pool's.
        </span>
        <span className="hw-l hw-rebuilt">
          Both rebuilt from the raw data on the signer's device and compared with the pool's.
        </span>
      </p>

      <div className="hw-sec hw-s-approvals">
        <div className="hw-sec-head">
          <p className="hw-sub">Approvals</p>
          <p className="hw-count">
            <span className="hw-c0">
              waiting for {FLOW.needed} of {FLOW.signers} passkeys
            </span>
            <span className="hw-c1">1 of {FLOW.signers}, one more needed</span>
            <span className="hw-c2">
              {FLOW.needed} of {FLOW.signers}, enough
            </span>
          </p>
        </div>
        <ul className="hw-slots">
          {FLOW.approvals.map((a, i) => (
            <li className="hw-slot" key={a.who}>
              <span className={`hw-ph ${i === 0 ? "hw-ph-approvalA" : "hw-ph-approvalB"}`}>
                {i === 0 ? "first approval" : "second approval"}
              </span>
              <span className={`hw-fill ${i === 0 ? "hw-approvalA" : "hw-approvalB"} hw-l`}>
                <strong>{a.who}</strong>
                <span className="hw-mono">approved, ledger {a.ledger}</span>
              </span>
              <Stamp
                shape="box"
                tone="success"
                className={`hw-stamp ${i === 0 ? "hw-stamp-a" : "hw-stamp-b"}`}
                hidden
              >
                approved
              </Stamp>
            </li>
          ))}
        </ul>
      </div>

      <div className="hw-sec hw-s-chain">
        <div className="hw-sec-head">
          <p className="hw-sub">On Stellar</p>
          <p className="hw-mono hw-swap">
            <span className="hw-ph hw-ph-executed">Not paid yet</span>
            <span className="hw-l hw-executed hw-ok">Paid, ledger {FLOW.executedLedger}</span>
          </p>
        </div>
        <div className="hw-bal">
          <p className="hw-bal-label">Treasury balance</p>
          <p className="hw-bal-values">
            <span className="hw-before hw-mono">{FLOW.balanceBefore} XLM</span>
            <span className="hw-swap">
              <span className="hw-ph hw-ph-balance">no change yet</span>
              <span className="hw-l hw-balance hw-bal-after">
                <span className="hw-arrow" aria-hidden="true">
                  &rarr;
                </span>
                <span className="hw-mono hw-after">{FLOW.balanceAfter} XLM</span>
                <span className="hw-mono hw-delta">-{FLOW.amount}</span>
              </span>
            </span>
          </p>
        </div>
      </div>

      <div className="hw-sec hw-s-books">
        <p className="hw-sub">Books, in XLM</p>
        <div className="hw-swap hw-books-swap">
          <span className="hw-ph hw-ph-books">This payout is not in the books yet.</span>
          <div className="hw-books hw-l">
            <p className="hw-cell">
              <span>Opening balance</span>
              <strong className="hw-mono">{FLOW.books.opening}</strong>
            </p>
            <p className="hw-cell">
              <span>{FLOW.books.movements} movements</span>
              <strong className="hw-mono">+{FLOW.books.net}</strong>
            </p>
            <p className="hw-cell">
              <span>Stellar, ledger {FLOW.books.throughLedger}</span>
              <strong className="hw-mono">{FLOW.books.chain}</strong>
            </p>
            <p className="hw-cell hw-ok">
              <span>Difference</span>
              <strong className="hw-mono">{FLOW.books.difference}</strong>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

interface StepWordsProps {
  readonly index: number;
}

/** A step's number, title, words and the ledger it is anchored to. */
function StepWords({ index }: StepWordsProps) {
  const c = COPY[index];
  if (!c) return null;
  return (
    <>
      <p className="how-num" aria-hidden="true">
        {String(index + 1).padStart(2, "0")}
      </p>
      <h3 className="how-title">{c.title}</h3>
      <p className="how-text">{c.text}</p>
      <p className="how-fact">{c.fact}</p>
    </>
  );
}

/**
 * The arrow's two strokes, from the note's words up to the card. The arrow stays in the clear space
 * under the card: its tip stops a hand's width below the card's plate and never touches the card.
 */
function arrowPath(
  fig: DOMRect,
  words: DOMRect,
  card: DOMRect,
): { readonly shaft: string; readonly head: string } {
  const tx = fig.width - 24;
  const sx = Math.min(tx + 6, words.right - fig.left - 10);
  const sy = words.top - fig.top - 4;
  // The tip is just under the card's plate, and never closer to the words than the head is tall.
  const ty = Math.min(card.bottom - fig.top + 22, sy - 20);
  const shaft = `M${sx.toFixed(1)} ${sy.toFixed(1)} C${sx.toFixed(1)} ${(sy - 10).toFixed(1)}, ${tx.toFixed(1)} ${(ty + 28).toFixed(1)}, ${tx.toFixed(1)} ${(ty + 5).toFixed(1)}`;
  const head = `M${(tx - 7).toFixed(1)} ${(ty + 15).toFixed(1)} L${tx.toFixed(1)} ${(ty + 4).toFixed(1)} L${(tx + 7).toFixed(1)} ${(ty + 15).toFixed(1)}`;
  return { shaft, head };
}

/**
 * The pinned section. The page pins it while the visitor scrolls through five stretches, one a step.
 * On the left the step's number, title and words change; on the right one proposal, the reference
 * payout, gains one visible change at each step and keeps the earlier ones, a little quieter. Both are
 * one function of how far through the pinned stretch the page is (how-flow.ts), so scrolling back
 * runs them backwards exactly, and it releases at both ends. Under the card its caption is on the left
 * and a handwritten note on the right whose arrow points up at the card from the clear space under
 * it, never touching it. With reduced motion, or in a window too short to pin, the steps are a plain list beside the
 * finished card. On a phone there is no pinned stage: each step is a block of its own, with the card
 * as it stands at the end of that step.
 */
export function How() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const figure = useRef<HTMLElement>(null);
  const steps = useRef<(HTMLLIElement | null)[]>([]);
  const states = useRef<(HTMLSpanElement | null)[]>([]);
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  const counter = useRef<HTMLSpanElement>(null);
  const noteWords = useRef<(HTMLSpanElement | null)[]>([]);
  const shafts = useRef<(SVGPathElement | null)[]>([]);
  const heads = useRef<(SVGPathElement | null)[]>([]);
  const staticLayout = useMedia(STATIC_QUERY);
  const phone = useMedia(PHONE_QUERY);
  useEffect(() => {
    const t = track.current;
    const st = stage.current;
    const fig = figure.current;
    if (!t || !st || !fig || phone) return;
    // Where each step's arrow goes is read from the laid-out card, again whenever its size changes.
    const aim = (): void => {
      const f = fig.getBoundingClientRect();
      const card = fig.querySelector(".how-card");
      if (!card) return;
      const cardBox = card.getBoundingClientRect();
      noteWords.current.forEach((words, i) => {
        const shaft = shafts.current[i];
        const head = heads.current[i];
        if (!words || !shaft || !head) return;
        const d = arrowPath(f, words.getBoundingClientRect(), cardBox);
        shaft.setAttribute("d", d.shaft);
        head.setAttribute("d", d.head);
      });
    };
    const paint = (p: number): void => {
      const w = weights(p);
      steps.current.forEach((s, i) => {
        if (s) setVar(s, "--w", staticLayout ? 1 : ease(w[i] ?? 0));
      });
      states.current.forEach((s, i) => {
        if (s) setVar(s, "--w", staticLayout ? (i === STEP_COUNT - 1 ? 1 : 0) : ease(w[i] ?? 0));
      });
      noteWords.current.forEach((s, i) => {
        if (s) setVar(s, "--w", staticLayout ? (i === STEP_COUNT - 1 ? 1 : 0) : ease(w[i] ?? 0));
      });
      const aw = (i: number): number => (staticLayout ? 0 : ease(w[i] ?? 0));
      // Only the arrow that is drawing is painted at all; the other four are skipped by the browser.
      const show = (s: SVGPathElement | null, i: number): void => {
        if (!s) return;
        setVar(s, "--aw", aw(i));
        const state = aw(i) > 0 ? "visible" : "hidden";
        if (s.getAttribute("visibility") !== state) s.setAttribute("visibility", state);
      };
      shafts.current.forEach(show);
      heads.current.forEach(show);
      const l = layers(staticLayout ? 1 : p);
      for (const name of LAYERS) {
        setVar(fig, `--on-${name}`, l[name].on);
        setVar(fig, `--age-${name}`, staticLayout ? 0 : l[name].age);
      }
      const f = clamp01(p) * STEP_COUNT;
      bars.current.forEach((b, i) => {
        if (b) setVar(b, "--sp", staticLayout ? 1 : segment(f, i, i + 1));
      });
      if (counter.current) {
        const text = `Step ${stepAt(staticLayout ? 1 : p).index + 1} of ${STEP_COUNT}`;
        if (counter.current.textContent !== text) counter.current.textContent = text;
      }
    };
    aim();
    const ro = new ResizeObserver(aim);
    ro.observe(fig);
    if (staticLayout) {
      paint(1);
      return () => ro.disconnect();
    }
    paint(0);
    const stop = follow(t, (box, vh) => {
      // The stage pins under the header and the sheet's tab, so its own height says where that is.
      const held = st.offsetHeight;
      const range = box.height - held;
      paint(range > 0 ? clamp01((vh - held - box.top) / range) : 0);
    });
    return () => {
      ro.disconnect();
      stop();
    };
  }, [staticLayout, phone]);
  const head = (
    <SectionHead
      lead={6}
      title={
        <span id="how-title">
          One payout, <Key shape="overdraw">start to finish.</Key>
        </span>
      }
      text="A real payout from our example treasury, step by step. A ledger is one numbered page of Stellar's record."
    />
  );
  return (
    <Sheet
      n="01"
      name="How it works"
      tone="blue"
      className="sheet-how"
      labelledBy="how-title"
      id="how-it-works"
    >
      {phone ? (
        <>
          {head}
          <ol className="how-list">
            {COPY.map((c, i) => (
              <li className="how-item" key={c.title}>
                <StepWords index={i} />
                <ProposalCard rest={i} />
              </li>
            ))}
          </ol>
        </>
      ) : (
        <div className="how-track" ref={track}>
          <div className="how-stage" ref={stage}>
            {head}
            <div className="how-body">
              <div className="how-left" data-rise="2">
                <ol className="how-steps">
                  {COPY.map((c, i) => (
                    <li
                      className="how-step"
                      key={c.title}
                      ref={(n) => {
                        steps.current[i] = n;
                      }}
                    >
                      <StepWords index={i} />
                    </li>
                  ))}
                </ol>
                <div className="how-progress" aria-hidden="true">
                  <span className="how-counter" ref={counter}>
                    Step 1 of {STEP_COUNT}
                  </span>
                  <div className="how-bars">
                    {COPY.map((c, i) => (
                      <span
                        key={c.title}
                        className="how-bar"
                        ref={(n) => {
                          bars.current[i] = n;
                        }}
                      />
                    ))}
                  </div>
                </div>
              </div>
              <figure className="how-figure" ref={figure}>
                <div className="how-card" data-rise="3">
                  <ProposalCard states={states} />
                </div>
                <figcaption className="how-cap" data-rise="4">
                  A real payout. Every figure comes from Stellar's record.
                </figcaption>
                <p className="how-note" data-rise="5" aria-hidden="true">
                  {NOTES.map((words, i) => (
                    <span
                      key={words}
                      className="how-note-words"
                      ref={(n) => {
                        noteWords.current[i] = n;
                      }}
                    >
                      {words}
                    </span>
                  ))}
                </p>
                <svg className="how-arrow" aria-hidden="true" focusable="false">
                  {NOTES.map((words, i) => (
                    <g key={words}>
                      <path
                        pathLength="1"
                        ref={(n) => {
                          shafts.current[i] = n;
                        }}
                      />
                      <path
                        className="how-arrow-head"
                        ref={(n) => {
                          heads.current[i] = n;
                        }}
                      />
                    </g>
                  ))}
                </svg>
              </figure>
            </div>
          </div>
        </div>
      )}
    </Sheet>
  );
}
