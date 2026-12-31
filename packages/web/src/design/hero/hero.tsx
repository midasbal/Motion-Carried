import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { HERO_SENTENCE, LOOKALIKE_END, PAYEE_END, REFUSAL_REASON } from "./bytes.js";
import { HandUnderline } from "./hand.js";
import "./hero.css";

const WORDS = ["Approve", "what", "you", "can", "read"] as const;

/** The film's five chapters, named as the chapter card shows them. */
const CHAPTER_NAMES = ["The bytes", "The decode", "The lie", "Carried", "The check"] as const;

/**
 * The sentence in three lines, so its letters can be set large and the points can find them. The
 * last line ends in the payee's last four characters, which the third scene swaps for the look-alike's.
 */
const SENTENCE_LINES = ((): readonly (readonly [string, string])[] => {
  const m = /^(\S+) (\S+ \S+) (.+)$/.exec(HERO_SENTENCE);
  const lines = m ? [m[1] ?? "", m[2] ?? "", m[3] ?? ""] : [HERO_SENTENCE];
  return lines.map((line) => [line, line.endsWith(PAYEE_END) ? PAYEE_END : ""] as const);
})();

const PHONE_QUERY = "(max-width: 40rem)";

/** Whether a media query holds now, kept up to date. */
function useMatch(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const update = (): void => setOn(m.matches);
    update();
    m.addEventListener("change", update);
    return () => m.removeEventListener("change", update);
  }, [query]);
  return on;
}

export interface HeroProps {
  /** The sentence under the headline: what the product is. */
  readonly what: string;
  /** The recompute card: the real one, which does its work as soon as the page loads. */
  readonly card: ReactNode;
  /** What stays in reach through the whole film: the main button. */
  readonly actions: ReactNode;
  /** The quieter links and the notes: under the main button on a wide screen, under the film on a phone, where the film has no room for them. */
  readonly more: ReactNode;
  /** Where the live version of the third scene is, for the caption that says the scene is an illustration. */
  readonly liveHref?: string;
}

/**
 * The first screen of the landing page, one film scrubbed by the scroll. The headline, the sentence
 * under it, the sentence the reference payout's bytes say, the recompute card and the links are all
 * real HTML in the order a reader meets them; the field of bytes is one canvas behind them, drawn
 * by `engine.ts`, which loads after the first paint. With no scripts, or with reduced motion, the
 * film is not played and the same parts are laid out as a plain page (hero.css).
 */
export function Hero({ what, card, actions, more, liveHref }: HeroProps) {
  const phone = useMatch(PHONE_QUERY);
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  // Each headline word's own number, for the order they come in.
  useLayoutEffect(() => {
    const root = stage.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>(".hero-headline .wi").forEach((inner, i) => {
      inner.style.setProperty("--w", String(i));
    });
  }, []);

  useEffect(() => {
    const t = track.current;
    const s = stage.current;
    const c = canvas.current;
    if (!t || !s || !c) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void import("./engine.js").then(({ startHero }) => {
      if (gone) return;
      const q = <E extends HTMLElement>(sel: string): E => s.querySelector(sel) as E;
      const all = (sel: string): HTMLElement[] => [...s.querySelectorAll<HTMLElement>(sel)];
      const engine = startHero({
        track: t,
        stage: s,
        canvas: c,
        words: all(".hero-headline .wd"),
        headline: q(".hero-headline"),
        sub: q(".hero-sub"),
        chapters: all(".hero-chapter .chap"),
        chapterBox: q(".hero-chapter"),
        skip: q(".hero-skip"),
        sentence: q(".hero-sentence"),
        lines: all(".hero-sentence .line"),
        strikes: all(".hero-sentence .strike"),
        endTrue: q(".tail .t-true"),
        endLie: q(".tail .t-lie"),
        refused: q(".stamp-refused"),
        reason: q(".verdict-reason"),
        carried: q(".stamp-carried"),
        caption: q(".verdict-caption"),
        card: q(".hero-card"),
        actions: q(".hero-actions"),
      });
      stop = engine.destroy;
    });
    return () => {
      gone = true;
      stop?.();
    };
  }, []);

  return (
    <section className="hero" data-testid="landing">
      <div className="hero-track" ref={track}>
        <div className="hero-stage" ref={stage}>
          <canvas className="hero-field" ref={canvas} />
          <p className="hero-chapter" aria-hidden="true">
            {CHAPTER_NAMES.map((name, i) => (
              <span className="chap" key={name}>
                <b>{String(i + 1).padStart(2, "0")}</b>
                {name}
              </span>
            ))}
          </p>
          <button type="button" className="hero-skip">
            Skip the film
          </button>
          <div className="hero-mid">
            <p className="hero-sentence" data-testid="hero-sentence">
              {SENTENCE_LINES.map(([line, end], i) => (
                <span key={line}>
                  {i > 0 && " "}
                  <span className="line" data-sample={line}>
                    {end === "" ? (
                      line
                    ) : (
                      <>
                        {line.slice(0, line.length - end.length)}
                        <span className="tail">
                          <span className="t-true">{end}</span>
                          <span className="t-lie" aria-hidden="true">
                            {LOOKALIKE_END}
                          </span>
                        </span>
                      </>
                    )}
                    <i className="strike" aria-hidden="true" />
                  </span>
                </span>
              ))}
            </p>
            <div className="hero-side">
              <div className="hero-card">{card}</div>
              <div className="hero-verdict">
                <div className="stamps" aria-hidden="true">
                  <p className="stamp stamp-refused">Refused</p>
                  <p className="stamp stamp-carried">Carried</p>
                </div>
                <p className="verdict-reason" aria-hidden="true">
                  {REFUSAL_REASON}
                </p>
                <p className="verdict-caption">
                  An illustration made with the reference payout, not a live check.
                  {liveHref !== undefined && (
                    <>
                      {" "}
                      <a className="live-link" href={liveHref}>
                        Try it live
                      </a>
                    </>
                  )}
                </p>
              </div>
            </div>
          </div>
          <div className="hero-left">
            <div className="hero-copy">
              <h1 className="sr-only">Motion Carried</h1>
              <p className="hero-headline" data-testid="tagline">
                {WORDS.map((word, i) => {
                  const last = i === WORDS.length - 1;
                  const inner = (
                    <span className="w">
                      <span className="wi">
                        {word}
                        {last && <span className="dot">.</span>}
                      </span>
                    </span>
                  );
                  return (
                    <span key={word}>
                      {i > 0 && " "}
                      {last ? (
                        <span className="wd hand-word">
                          {inner}
                          <HandUnderline />
                        </span>
                      ) : (
                        <span className="wd">{inner}</span>
                      )}
                    </span>
                  );
                })}
              </p>
              <p className="hero-sub" data-testid="what-it-is">
                <span className="hero-sub-in">{what}</span>
              </p>
            </div>
            <div className="hero-actions">
              {actions}
              {!phone && more}
            </div>
          </div>
        </div>
      </div>
      {phone && <div className="hero-more">{more}</div>}
    </section>
  );
}
