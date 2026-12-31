import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { HERO_SENTENCE } from "./bytes.js";
import { HandUnderline } from "./hand.js";
import "./hero.css";

const WORDS = ["Approve", "what", "you", "can", "read"] as const;

/** The sentence in three lines, so its letters can be set large and the points can find them. */
const SENTENCE_LINES = ((): readonly string[] => {
  const m = /^(\S+) (\S+ \S+) (.+)$/.exec(HERO_SENTENCE);
  return m ? [m[1] ?? "", m[2] ?? "", m[3] ?? ""] : [HERO_SENTENCE];
})();

export interface HeroProps {
  /** The sentence under the headline: what the product is. */
  readonly what: string;
  /** The recompute card: the real one, which does its work as soon as the page loads. */
  readonly card: ReactNode;
  /** What the person does next: the main button, the quieter links, the guide's notes. */
  readonly actions: ReactNode;
}

/**
 * The first screen of the landing page, one film scrubbed by the scroll. The headline, the sentence
 * under it, the sentence the reference payout's bytes say, the recompute card and the links are all
 * real HTML in the order a reader meets them; the field of bytes is one canvas behind them, drawn
 * by `engine.ts`, which loads after the first paint. With no scripts, or with reduced motion, the
 * film is not played and the same parts are laid out as a plain page (hero.css).
 */
export function Hero({ what, card, actions }: HeroProps) {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  // Which words share a line, so "rise" can lift a line at a time; also each word's own number.
  useLayoutEffect(() => {
    const root = stage.current;
    if (!root) return;
    const assign = (): void => {
      const words = [...root.querySelectorAll<HTMLElement>(".hero-headline .wd")];
      let line = -1;
      let top = Number.NEGATIVE_INFINITY;
      words.forEach((w, i) => {
        if (Math.abs(w.offsetTop - top) > 6) {
          line += 1;
          top = w.offsetTop;
        }
        const inner = w.querySelector<HTMLElement>(".wi");
        inner?.style.setProperty("--w", String(i));
        inner?.style.setProperty("--l", String(line));
      });
    };
    assign();
    const ro = new ResizeObserver(assign);
    ro.observe(root);
    void document.fonts?.ready.then(assign);
    return () => ro.disconnect();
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
      const engine = startHero({
        track: t,
        stage: s,
        canvas: c,
        words: [...s.querySelectorAll<HTMLElement>(".hero-headline .wd")],
        sub: q(".hero-sub"),
        sentence: q(".hero-sentence"),
        lines: [...s.querySelectorAll<HTMLElement>(".hero-sentence .line")],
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
          <div className="hero-mid">
            <p className="hero-sentence" data-testid="hero-sentence">
              {SENTENCE_LINES.map((line, i) => (
                <span key={line}>
                  {i > 0 && " "}
                  <span className="line">{line}</span>
                </span>
              ))}
            </p>
            <div className="hero-card">{card}</div>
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
            <div className="hero-actions">{actions}</div>
          </div>
        </div>
      </div>
    </section>
  );
}
