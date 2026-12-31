import {
  type CSSProperties,
  type MutableRefObject,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { STEPS, shorten } from "./facts.js";
import { clamp01, ease, follow, segment, setVar } from "./frame.js";
import { SectionHead } from "./head.js";
import { FLOW, LAYERS, layers, STEP_COUNT, weights } from "./how-flow.js";
import "./how.css";

/** The five steps of the reference payout: the words are new copy, every figure in them is the record's. */
const COPY: readonly { readonly title: string; readonly text: string; readonly fact: string }[] = [
  {
    title: "Someone proposes a payout.",
    text: "It says what the chain should do, as one plain sentence. Its id is computed from the payout's own bytes, so a changed payout is a different proposal.",
    fact: `Opened with the treasury read at ledger ${STEPS[0]?.ledger}`,
  },
  {
    title: "Each signer's device recomputes it.",
    text: "Before anyone approves, their own device rebuilds the id and the digest from the bytes and compares them with the pool's. A pool that lies is refused.",
    fact: `First approval seen in ledger ${STEPS[1]?.ledger}`,
  },
  {
    title: "Two passkeys approve.",
    text: "The rule for this payout asks for two of the three passkeys. Each one approves on its own device, and the second makes the proposal ready.",
    fact: `Second approval seen in ledger ${STEPS[2]?.ledger}`,
  },
  {
    title: "The chain executes it.",
    text: `The treasury sends exactly what was approved, once. Its balance steps down by ${FLOW.amount} XLM and by nothing else.`,
    fact: `Executed in ledger ${STEPS[3]?.ledger}`,
  },
  {
    title: "The books prove it.",
    text: "Every movement from the opening balance adds up to the balance the chain itself reports. The difference is 0.",
    fact: `Proved through ledger ${STEPS[4]?.ledger}`,
  },
];

/** The word on the card's corner at each step. */
const STATES = ["Proposed", "Checked", "Approved", "Executed", "Proved"] as const;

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

/** One proposal, the reference payout: the same card at every step, with parts that arrive. */
function ProposalCard({ rest, states }: CardProps) {
  return (
    <div className="hw" data-rest={rest} style={rest === undefined ? undefined : restAt(rest)}>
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
        Allowed by rule {FLOW.rule}, which asks for {FLOW.needed} of {FLOW.signers} passkeys.
      </p>

      <dl className="hw-ids">
        <div className="hw-id">
          <dt>Proposal id</dt>
          <dd>{brief(FLOW.id)}</dd>
          <dd className="hw-l hw-rebuilt hw-ok">Matches</dd>
        </div>
        <div className="hw-id hw-l hw-rebuilt">
          <dt>Digest</dt>
          <dd>{brief(FLOW.digest)}</dd>
          <dd className="hw-ok">Matches</dd>
        </div>
      </dl>
      <p className="hw-note hw-l hw-rebuilt">
        Both rebuilt from the bytes on the signer's device and compared with the pool's.
      </p>

      <div className="hw-sec hw-s-approvals">
        <div className="hw-sec-head">
          <p className="hw-sub">Approvals</p>
          <p className="hw-count">
            <span className="hw-c0">0 of {FLOW.signers}</span>
            <span className="hw-c1">1 of {FLOW.signers}</span>
            <span className="hw-c2">
              {FLOW.needed} of {FLOW.signers}
            </span>
          </p>
        </div>
        <ul className="hw-slots">
          {FLOW.approvals.map((a, i) => (
            <li className="hw-slot" key={a.who}>
              <span className={`hw-fill ${i === 0 ? "hw-approvalA" : "hw-approvalB"} hw-l`}>
                <strong>{a.who}</strong>
                <span className="hw-mono">approved, seen in ledger {a.ledger}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div className="hw-sec hw-s-chain">
        <div className="hw-sec-head">
          <p className="hw-sub">On the chain</p>
          <p className="hw-mono hw-l hw-executed hw-ok">Executed, ledger {FLOW.executedLedger}</p>
        </div>
        <div className="hw-bal">
          <p className="hw-bal-label">Treasury balance</p>
          <p className="hw-bal-values">
            <span className="hw-before hw-mono">{FLOW.balanceBefore} XLM</span>
            <span className="hw-l hw-balance hw-bal-after">
              <span className="hw-arrow" aria-hidden="true">
                &rarr;
              </span>
              <span className="hw-mono hw-after">{FLOW.balanceAfter} XLM</span>
              <span className="hw-mono hw-delta">-{FLOW.amount}</span>
            </span>
          </p>
        </div>
      </div>

      <div className="hw-sec hw-s-books">
        <p className="hw-sub">Books, in XLM</p>
        <div className="hw-books hw-l">
          <p className="hw-cell">
            <span>Opening</span>
            <strong className="hw-mono">{FLOW.books.opening}</strong>
          </p>
          <p className="hw-cell">
            <span>{FLOW.books.movements} movements</span>
            <strong className="hw-mono">+{FLOW.books.net}</strong>
          </p>
          <p className="hw-cell">
            <span>Chain, ledger {FLOW.books.throughLedger}</span>
            <strong className="hw-mono">{FLOW.books.chain}</strong>
          </p>
          <p className="hw-cell hw-ok">
            <span>Difference</span>
            <strong className="hw-mono">{FLOW.books.difference}</strong>
          </p>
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
 * The pinned section. The page pins it while the visitor scrolls through five stretches, one a step.
 * On the left the step's number, title and words change; on the right one proposal, the reference
 * payout, gains one visible change at each step and keeps the earlier ones, a little quieter. Both are
 * one function of how far through the pinned stretch the page is (how-flow.ts), so scrolling back
 * runs them backwards exactly, and it releases at both ends. With reduced motion, or in a window too
 * short to pin, the steps are a plain list beside the finished card. On a phone there is no pinned
 * stage: each step is a block of its own, with the card as it stands at the end of that step.
 */
export function How() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const figure = useRef<HTMLElement>(null);
  const steps = useRef<(HTMLLIElement | null)[]>([]);
  const states = useRef<(HTMLSpanElement | null)[]>([]);
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  const staticLayout = useMedia(STATIC_QUERY);
  const phone = useMedia(PHONE_QUERY);
  useEffect(() => {
    const t = track.current;
    const st = stage.current;
    const fig = figure.current;
    if (!t || !st || !fig || phone) return;
    const paint = (p: number): void => {
      const w = weights(p);
      steps.current.forEach((s, i) => {
        if (s) setVar(s, "--w", staticLayout ? 1 : ease(w[i] ?? 0));
      });
      states.current.forEach((s, i) => {
        if (s) setVar(s, "--w", staticLayout ? (i === STEP_COUNT - 1 ? 1 : 0) : ease(w[i] ?? 0));
      });
      const l = layers(staticLayout ? 1 : p);
      for (const name of LAYERS) {
        setVar(fig, `--on-${name}`, l[name].on);
        setVar(fig, `--age-${name}`, staticLayout ? 0 : l[name].age);
      }
      const f = clamp01(p) * STEP_COUNT;
      bars.current.forEach((b, i) => {
        if (b) setVar(b, "--sp", staticLayout ? 1 : segment(f, i, i + 1));
      });
    };
    if (staticLayout) {
      paint(1);
      return;
    }
    paint(0);
    return follow(t, (box, vh) => {
      // The stage pins under the header and the sheet's tab, so its own height says where that is.
      const held = st.offsetHeight;
      const range = box.height - held;
      paint(range > 0 ? clamp01((vh - held - box.top) / range) : 0);
    });
  }, [staticLayout, phone]);
  const head = (
    <SectionHead
      title={
        <span id="how-title">
          One payout, <Key shape="overdraw">start to finish.</Key>
        </span>
      }
      text="This is the reference treasury's first payout, from its recorded ledgers. Scroll through it."
    />
  );
  return (
    <Sheet n="01" name="How it works" tone="blue" className="sheet-how" labelledBy="how-title">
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
              <div className="how-left">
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
                <div className="how-bars" aria-hidden="true">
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
              <figure className="how-figure" ref={figure}>
                <ProposalCard states={states} />
                <figcaption className="how-cap">
                  Recorded: the reference payout, every figure from its ledgers.
                </figcaption>
                <Note aim="ul" className="how-note">
                  each step adds a line
                </Note>
              </figure>
            </div>
          </div>
        </div>
      )}
    </Sheet>
  );
}
