import { useEffect, useRef } from "react";
import { packVerifyPath, type ReferencePack } from "../../data/reference.js";
import { Link } from "../../router.js";
import { amountAt } from "../count.js";
import { Key } from "../marks.js";
import { Sheet } from "../sheet.js";
import {
  BOOKS_DIFFERENCE,
  CHAIN_BALANCE,
  CLOSING_BALANCE,
  lumens,
  MONEY_IN,
  MONEY_OUT,
  MOVEMENTS,
  OPENING_BALANCE,
  PROVED_THROUGH,
} from "./facts.js";
import { clamp01, ease, follow, segment, setVar } from "./frame.js";
import { SectionHead } from "./head.js";
import "../count.css";
import "./books.css";

/** The committed pack these books are read from (`/reference/audit-pack.json`, see facts.ts): Verify checks it by this name. */
const BOOKS_PACK: ReferencePack = "smart-honest";

// Every figure below is the recorded pack's (facts.ts, checked against the pack by facts.test.ts).
const OURS = lumens(CLOSING_BALANCE);
const CHAIN = lumens(CHAIN_BALANCE);
const START = lumens(OPENING_BALANCE);
const IN = `+${lumens(MONEY_IN)}`;
const OUT = `-${lumens(MONEY_OUT)}`;
const DIFFERENCE = lumens(BOOKS_DIFFERENCE);

const STANDING = MOVEMENTS.filter(
  (m) => m.delta < 0n && m.what.startsWith("Standing order"),
).length;
const PAYOUTS = MOVEMENTS.filter((m) => m.delta < 0n).length - STANDING;

/** Where each bar sits along its track, as a share of the money that came in (the money out is a sliver of it). */
const SCALE = Number(MONEY_IN);
const KEPT = Number(CLOSING_BALANCE) / SCALE;

type Phase = "r1" | "r2" | "r3" | "r4" | "tot";

interface Row {
  readonly key: Phase;
  readonly op: string;
  readonly what: string;
  readonly amount: string;
  readonly sub: string;
  /** The bar's start and end as a share of the track. */
  readonly from: number;
  readonly to: number;
}

/** How the books got to their figure: where they started, what came in, what went out, the total. */
const ROWS: readonly Row[] = [
  { key: "r1", op: "", what: "Started with", amount: START, sub: "", from: 0, to: 0 },
  { key: "r2", op: "+", what: "Money in", amount: IN, sub: "", from: 0, to: 1 },
  {
    key: "r3",
    op: "-",
    what: "Money out",
    amount: OUT,
    sub: `${PAYOUTS} payout and ${STANDING} standing order payments`,
    from: KEPT,
    to: 1,
  },
  { key: "r4", op: "=", what: "Total", amount: OURS, sub: "", from: 0, to: KEPT },
];

/** A figure that counts to its recorded text: the text is in the markup for readers, the count sits over it (count.css). */
function Num({
  final,
  phase,
  align = "end",
}: {
  final: string;
  phase: Phase;
  align?: "start" | "end";
}) {
  return (
    <span className={`count count-${align}`}>
      <span className="count-final">{final}</span>
      <span className="count-now" aria-hidden="true" data-count={phase} data-final={final}>
        {final}
      </span>
    </span>
  );
}

/** The match mark: a ring with an equals sign in it, drawn and stamped by `--mark`. */
function Mark() {
  return (
    <svg className="bk-stamp" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
      <circle className="bk-ring" cx="60" cy="60" r="52" pathLength="1" />
      <circle className="bk-ring-fine" cx="60" cy="60" r="44" pathLength="1" />
      <path className="bk-eq bk-eq-1" d="M36 50 H84" pathLength="1" />
      <path className="bk-eq bk-eq-2" d="M36 71 H84" pathLength="1" />
    </svg>
  );
}

/**
 * The books in one idea: our books say a figure, the chain says the same figure, and they match.
 * Underneath, the add-up that got the books there (where they started, money in, money out, the total),
 * and the difference, 0, last. The page's scroll position draws it in that order: the rows one after
 * another, then the two big figures count to their values, then the match mark stamps in, then the
 * difference settles. It is a function of position, so it runs backwards when scrolled back; with
 * reduced motion everything is shown, still.
 */
export function Books() {
  const body = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const counts = [...el.querySelectorAll<HTMLElement>("[data-count]")].map((node) => ({
      node,
      phase: node.dataset.count as Phase,
      final: node.dataset.final ?? "",
      at: amountAt(node.dataset.final ?? "0"),
    }));
    return follow(el, (box, vh) => {
      // 0 as the upper part of the panel comes up into the window, 1 once the whole panel is in it.
      const anchor = box.top + box.height * 0.4;
      const p = clamp01((vh * 0.92 - anchor) / (vh * 0.38));
      const v: Record<Phase, number> = {
        r1: ease(segment(p, 0, 0.14)),
        r2: ease(segment(p, 0.12, 0.36)),
        r3: ease(segment(p, 0.36, 0.56)),
        r4: ease(segment(p, 0.56, 0.74)),
        tot: ease(segment(p, 0.72, 0.9)),
      };
      for (const k of Object.keys(v) as Phase[]) setVar(el, `--${k}`, v[k]);
      setVar(el, "--mark", segment(p, 0.88, 0.98));
      setVar(el, "--zero", ease(segment(p, 0.94, 1)));
      for (const c of counts) {
        const text = v[c.phase] >= 1 ? c.final : c.at(v[c.phase]);
        if (c.node.textContent !== text) c.node.textContent = text;
      }
    });
  }, []);
  return (
    <Sheet
      n="05"
      name="The books"
      tone="green"
      className="sheet-bk"
      labelledBy="bk-title"
      id="the-books"
    >
      <div className="bk-in">
        <SectionHead
          lead={7}
          title={
            <span id="bk-title">
              Every coin <Key shape="double">accounted for.</Key>
            </span>
          }
          text="Our books and Stellar's own record must agree. Here are the example treasury's, added up in front of you."
        />
        <figure
          className="bk-figure pcard"
          data-rise="2"
          ref={body}
          aria-label={`Our books say ${OURS} XLM. The chain says ${CHAIN} XLM. They match. The books started with ${START}, took in ${lumens(MONEY_IN)} and paid out ${lumens(MONEY_OUT)}. The difference is ${DIFFERENCE}.`}
        >
          <div className="bk-match">
            <div className="bk-side bk-ours">
              <p className="bk-label">Our books</p>
              <p className="bk-big">
                <Num final={OURS} phase="tot" align="start" />
                <span className="bk-unit">XLM</span>
              </p>
              <p className="bk-cap">added up from every payment</p>
            </div>
            <div className="bk-mid">
              <Mark />
              <p className="bk-says">They match</p>
            </div>
            <div className="bk-side bk-chain">
              <p className="bk-label">The chain</p>
              <p className="bk-big">
                <Num final={CHAIN} phase="tot" align="start" />
                <span className="bk-unit">XLM</span>
              </p>
              <p className="bk-cap">Stellar's own record, ledger {PROVED_THROUGH}</p>
            </div>
          </div>

          <div className="bk-add">
            <p className="bk-add-title">How our books got there</p>
            <ol className="bk-rows">
              {ROWS.map((r) => (
                <li className={`bk-row bk-${r.key}`} key={r.key}>
                  <p className="bk-what">
                    <span className="bk-op" aria-hidden="true">
                      {r.op}
                    </span>
                    {r.what}
                  </p>
                  <span className="bk-track" aria-hidden="true">
                    <span
                      className="bk-bar"
                      ref={(n) => {
                        if (n) {
                          n.style.setProperty("--from", r.from.toFixed(5));
                          n.style.setProperty("--to", r.to.toFixed(5));
                        }
                      }}
                    />
                  </span>
                  <p className="bk-amt">
                    <Num final={r.amount} phase={r.key} />
                    <span className="bk-amt-unit">XLM</span>
                  </p>
                  {r.sub !== "" && <p className="bk-sub">{r.sub}</p>}
                </li>
              ))}
            </ol>
          </div>

          <div className="bk-diff">
            <p className="bk-diff-label">The difference between the two</p>
            <p className="bk-diff-fig">{DIFFERENCE}</p>
            <Link
              className="link-line bk-pack"
              href={packVerifyPath(BOOKS_PACK)}
              data-testid="books-check"
            >
              Check these books
            </Link>
          </div>
        </figure>
      </div>
    </Sheet>
  );
}
