import { type ReactNode, useEffect, useRef } from "react";
import { useGuide } from "../../pages/guide.js";
import { Link } from "../../router.js";
import { Key } from "../marks.js";
import { Sheet } from "../sheet.js";
import { animate, ease, prefersReducedMotion, segment } from "./frame.js";
import { SectionHead } from "./head.js";
import "./currents.css";

type Kind = "signers" | "auditors";

/** Lines a second the dots travel along a line (a full line takes about nine seconds): slow and steady. */
const FLOW_RATE = 0.11;

interface Pt {
  readonly x: number;
  readonly y: number;
}
interface Line {
  readonly a: Pt;
  readonly b: Pt;
  /** Where its dots are along it, 0 to 1, and how fast it runs relative to the others. */
  readonly offsets: readonly number[];
  readonly speed: number;
}

const bez = (a: Pt, c1: Pt, c2: Pt, b: Pt, t: number): Pt => {
  const u = 1 - t;
  const w0 = u * u * u;
  const w1 = 3 * u * u * t;
  const w2 = 3 * u * t * t;
  const w3 = t * t * t;
  return {
    x: w0 * a.x + w1 * c1.x + w2 * c2.x + w3 * b.x,
    y: w0 * a.y + w1 * c1.y + w2 * c2.y + w3 * b.y,
  };
};

/** The geometry of a drawing for a canvas of a given size, in CSS pixels. */
function layout(kind: Kind, w: number, h: number): { lines: Line[]; source: Pt[]; sink: Pt[] } {
  const pad = 26;
  if (kind === "signers") {
    // Four signer points down the left side, one proposal at the right.
    const source = [0, 1, 2, 3].map((i) => ({ x: pad + 8, y: h * (0.18 + (i * 0.64) / 3) }));
    const sink = [{ x: w - pad - 22, y: h * 0.5 }];
    const lines = source.map((a, i) => ({
      a,
      b: { x: sink[0]?.x ?? 0, y: (sink[0]?.y ?? 0) + (i - 1.5) * 9 },
      offsets: [0, 0.34, 0.68].map((o) => (o + i * 0.11) % 1),
      speed: 0.9 + 0.08 * i,
    }));
    return { lines, source, sink };
  }
  // One treasury at the left, many movements fanning out to rows of the books at the right.
  const rows = 7;
  const source = [{ x: pad + 12, y: h * 0.5 }];
  const sink = Array.from({ length: rows }, (_, i) => ({
    x: w - pad - 54,
    y: h * (0.14 + (i * 0.72) / (rows - 1)),
  }));
  const lines = sink.map((b, i) => ({
    a: source[0] as Pt,
    b,
    offsets: [0, 0.5].map((o) => (o + i * 0.137) % 1),
    speed: 0.75 + 0.07 * ((i * 5) % 7),
  }));
  return { lines, source, sink };
}

function Drawing({ kind }: { kind: Kind }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    // Read from the canvas itself, so the sheet's colour (`--tone`) reaches it.
    const css = getComputedStyle(cv);
    const col = (name: string): string => css.getPropertyValue(name).trim() || "#000";
    const faint = col("--line-strong");
    const light = col("--ink");
    const accent = col("--tone");
    const ground = col("--surface");
    let w = 0;
    let h = 0;
    let geo = layout(kind, 1, 1);
    let ptr: Pt | undefined;
    let pull = 0; // how much the pointer is felt, eased
    let clock = 0;

    const size = (): void => {
      const r = cv.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, Math.round(r.width));
      h = Math.max(1, Math.round(r.height));
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      geo = layout(kind, w, h);
      draw();
    };

    /** Control points of a line, bent toward the pointer. */
    const ctrl = (l: Line): [Pt, Pt] => {
      const dx = (l.b.x - l.a.x) * 0.5;
      let c1: Pt = { x: l.a.x + dx, y: l.a.y };
      let c2: Pt = { x: l.b.x - dx, y: l.b.y };
      const at = ptr;
      if (at && pull > 0.001) {
        const bend = (c: Pt): Pt => {
          const d = Math.hypot(at.x - c.x, at.y - c.y);
          const k = pull * Math.exp(-((d / 220) ** 2)) * 0.75;
          return { x: c.x + (at.x - c.x) * k, y: c.y + (at.y - c.y) * k };
        };
        c1 = bend(c1);
        c2 = bend(c2);
      }
      return [c1, c2];
    };

    const draw = (): void => {
      ctx.clearRect(0, 0, w, h);
      const quick = 1 + pull * 1.3;
      // Signers: each one lights as it approves, in turn, and the proposal fills as they do.
      const lap = (clock / 9) % 1;
      const lit = geo.source.map((_, i) =>
        kind === "signers" ? ease(segment(lap, 0.08 + i * 0.17, 0.16 + i * 0.17)) : 1,
      );
      const fade = kind === "signers" ? 1 - ease(segment(lap, 0.9, 1)) : 1;
      for (const l of geo.lines) {
        const [c1, c2] = ctrl(l);
        ctx.beginPath();
        ctx.moveTo(l.a.x, l.a.y);
        ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, l.b.x, l.b.y);
        ctx.strokeStyle = faint;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      geo.lines.forEach((l, li) => {
        const [c1, c2] = ctrl(l);
        for (const o of l.offsets) {
          // Slowly and without a stop: toward the document for the signers, outward to the books for the auditors.
          const t = (o + clock * FLOW_RATE * l.speed * quick) % 1;
          const p = bez(l.a, c1, c2, l.b, t);
          const on = kind === "signers" ? (lit[li] ?? 0) * fade : 1;
          ctx.globalAlpha = 0.4 + 0.6 * Math.sin(Math.PI * t);
          ctx.fillStyle = on > 0.5 || kind !== "signers" ? accent : light;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 2.4, 0, Math.PI * 2);
          ctx.fill();
        }
      });
      ctx.globalAlpha = 1;
      // Sources.
      geo.source.forEach((p, i) => {
        const on = lit[i] ?? 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, kind === "signers" ? 8 : 10, 0, Math.PI * 2);
        ctx.fillStyle = ground;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = on > 0.5 ? accent : light;
        ctx.stroke();
        if (on > 0.02) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, (kind === "signers" ? 8 : 10) - 3.5, 0, Math.PI * 2);
          ctx.globalAlpha = on * fade;
          ctx.fillStyle = accent;
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      });
      // Sinks: one proposal, or the rows of the books.
      if (kind === "signers") {
        const s = geo.sink[0] as Pt;
        const count = lit.filter((v) => v > 0.5).length;
        ctx.fillStyle = ground;
        ctx.strokeStyle = light;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.roundRect(s.x - 20, s.y - 30, 44, 60, 5);
        ctx.fill();
        ctx.stroke();
        for (let i = 0; i < 4; i++) {
          ctx.fillStyle = i < count ? accent : faint;
          ctx.fillRect(s.x - 12, s.y - 20 + i * 10, 28, 4);
        }
      } else {
        geo.sink.forEach((p, i) => {
          // A row of the books: a short bar that writes itself as a dot arrives.
          let flash = 0;
          const l = geo.lines[i];
          if (l) {
            for (const o of l.offsets) {
              const t = (o + clock * FLOW_RATE * l.speed * quick) % 1;
              flash = Math.max(
                flash,
                ease(segment(t, 0.9, 1)) * (1 - ease(segment(t, 0.995, 1.0001))),
              );
            }
          }
          ctx.fillStyle = faint;
          ctx.fillRect(p.x + 8, p.y - 2, 46, 4);
          ctx.fillStyle = accent;
          ctx.globalAlpha = 0.35 + 0.65 * flash;
          ctx.fillRect(p.x + 8, p.y - 2, 12 + (34 * ((i * 37) % 10)) / 10, 4);
          ctx.globalAlpha = 1;
        });
      }
    };

    const move = (e: PointerEvent): void => {
      const r = cv.getBoundingClientRect();
      ptr = { x: e.clientX - r.left, y: e.clientY - r.top };
      target = 1;
    };
    const leave = (): void => {
      target = 0;
    };
    let target = 0;
    const host = cv.parentElement ?? cv;
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerleave", leave);
    const ro = new ResizeObserver(size);
    ro.observe(cv);
    size();
    const reduced = prefersReducedMotion();
    if (reduced) clock = 2.2;
    draw();
    const stop = animate(cv, (_now, dt) => {
      const secs = Math.min(dt, 64) / 1000;
      pull += (target - pull) * Math.min(1, secs * 6);
      clock += secs * (1 + pull * 1.3);
      draw();
    });
    return () => {
      stop();
      ro.disconnect();
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
    };
  }, [kind]);
  return <canvas className="cu-canvas" ref={canvas} />;
}

/** What each drawing shows, for a screen reader: the drawing itself is a picture and carries no text. */
const DESCRIPTIONS: Record<Kind, string> = {
  signers:
    "Illustration: four signers each send a line of small dots to one document, the payout. The dots are approvals on their way.",
  auditors:
    "Illustration: one treasury sends a line of small dots to each row of its books, one row for every payment.",
};

function Card({
  kind,
  label,
  title,
  text,
  button,
}: {
  kind: Kind;
  label: string;
  title: string;
  text: string;
  button: ReactNode;
}) {
  return (
    <article className={`cu-card pcard cu-${kind}`} data-rise={kind === "signers" ? 2 : 3}>
      <p className="cu-label">{label}</p>
      <div className="cu-art">
        <Drawing kind={kind} />
        <span className="sr-only">{DESCRIPTIONS[kind]}</span>
      </div>
      <h3 className="cu-title">{title}</h3>
      <p className="cu-text">{text}</p>
      <p className="cu-action">{button}</p>
    </article>
  );
}

/** Two cards, one for the people who sign and one for the people who audit, each with a small drawing of a current. */
export function Currents() {
  const guide = useGuide();
  return (
    <Sheet
      n="06"
      name="Who it is for"
      tone="blue"
      className="sheet-cu"
      labelledBy="cu-title"
      id="who-it-is-for"
    >
      <div className="cu-in">
        <SectionHead
          lead={7}
          title={
            <span id="cu-title">
              For the people who sign and the people who <Key shape="swoop">check.</Key>
            </span>
          }
          text="The same facts, for the people who approve payouts and the people who check the books later."
        />
        <div className="cu-cards">
          <Card
            kind="signers"
            label="For signers"
            title="Several approve, one payout."
            text="Each signer approves on their own device, after it checks what the payout will do. It runs only when enough signers have approved."
            button={
              <Link
                className="pill"
                data-press="solid"
                href="/create"
                onClick={() => guide.start("own")}
              >
                Make your own <span className="pill-arrow">&rarr;</span>
              </Link>
            }
          />
          <Card
            kind="auditors"
            label="For auditors"
            title="Every payment goes in the books."
            text="Each payment out of the treasury lands in its books, and the books are checked against Stellar. Anyone can check the audit pack, the file that holds them."
            button={
              <Link
                className="pill"
                data-press="solid"
                href="/verify"
                data-testid="audit-check-pack"
              >
                Check an audit pack <span className="pill-arrow">&rarr;</span>
              </Link>
            }
          />
        </div>
      </div>
    </Sheet>
  );
}
