import { useEffect, useRef } from "react";
import { watchRefusalLink } from "../../data/reference.js";
import { Arrow, ButtonLink, Underline as Key, Note, SectionHead, Sheet } from "../kit/index.js";
import { animate, clamp01, ease, enter, follow, prefersReducedMotion } from "./frame.js";
import "./doors.css";

type Kind = "refuse" | "check";

interface Pt {
  readonly x: number;
  readonly y: number;
}

const STEP = 15;

/** Points along a polyline at a spacing, corners included. */
function along(path: readonly Pt[], gap: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i] as Pt;
    const b = path[i + 1] as Pt;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(1, Math.round(len / gap));
    for (let k = 0; k < n; k++) {
      out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
    }
  }
  const last = path[path.length - 1];
  if (last) out.push(last);
  return out;
}

/**
 * A field of dots on a grid. "refuse": a seal of dots, and under the pointer a circle in which the
 * field shows what is behind it, a cross: the device's refusal. "check": a stamp outline with a tick
 * in three layers that slide against each other as the pointer moves, so the figure seems to be
 * moved inside. Drawn on the shared frame loop and only while on screen; still with reduced motion.
 */
function Figure({ kind }: { kind: Kind }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = canvas.current;
    if (!cv) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    // Read from the canvas itself, so the sheet's colour (`--tone`) reaches it.
    const css = getComputedStyle(cv);
    const col = (name: string): string => css.getPropertyValue(name).trim() || "#000";
    const light = col("--ink");
    const accent = col("--tone");
    const muted = col("--line-strong");
    let w = 0;
    let h = 0;
    let ptr: Pt = { x: 0.5, y: 0.5 };
    let into = 0;
    let target = 0;
    let clock = 0;
    // The dots breathe for a few seconds once on screen, then only while the pointer is in: still once
    // settled. Their gathering still follows the scroll.
    let budget = 4;
    let drawnAt = -1;
    // How far the dots have come together as the card arrives, 0 (scattered) to 1 (the figure).
    let asm = 1;
    let stamp: Pt[] = [];
    let tick: Pt[] = [];
    /** Where a dot starts from: a fixed scatter per dot, so the same figure forms each time. */
    const scatter = (k: number): Pt => {
      const a = Math.sin(k * 12.9898) * 43758.5453;
      const b = Math.sin(k * 78.233 + 1.7) * 24634.6345;
      return { x: (a - Math.floor(a) - 0.5) * 2, y: (b - Math.floor(b) - 0.5) * 2 };
    };
    /** A dot's place while assembling: its figure position plus the scatter, shrinking as it settles. */
    const gather = (x: number, y: number, k: number): Pt => {
      if (asm >= 1) return { x, y };
      const s = scatter(k);
      const away = (1 - asm) ** 2;
      return { x: x + s.x * w * 0.5 * away, y: y + s.y * h * 0.7 * away };
    };

    const size = (): void => {
      const r = cv.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = Math.max(1, Math.round(r.width));
      h = Math.max(1, Math.round(r.height));
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const cx = w / 2;
      const cy = h / 2;
      const s = Math.min(w, h);
      if (kind === "check") {
        const rw = s * 0.82;
        const rh = s * 0.58;
        const x0 = cx - rw / 2;
        const y0 = cy - rh / 2;
        stamp = along(
          [
            { x: x0, y: y0 },
            { x: x0 + rw, y: y0 },
            { x: x0 + rw, y: y0 + rh },
            { x: x0, y: y0 + rh },
            { x: x0, y: y0 },
          ],
          STEP * 0.9,
        );
        tick = along(
          [
            { x: cx - s * 0.2, y: cy + s * 0.01 },
            { x: cx - s * 0.06, y: cy + s * 0.15 },
            { x: cx + s * 0.22, y: cy - s * 0.15 },
          ],
          STEP * 0.8,
        );
      }
      draw();
    };

    const draw = (): void => {
      ctx.clearRect(0, 0, w, h);
      const cx = w / 2;
      const cy = h / 2;
      const s = Math.min(w, h);
      if (kind === "refuse") {
        const R = s * 0.36;
        const px = ptr.x * w;
        const py = ptr.y * h;
        const reach = 78 * into;
        const cols = Math.floor(w / STEP);
        const rows = Math.floor(h / STEP);
        const ox = (w - (cols - 1) * STEP) / 2;
        const oy = (h - (rows - 1) * STEP) / 2;
        for (let i = 0; i < cols; i++) {
          for (let j = 0; j < rows; j++) {
            const x = ox + i * STEP;
            const y = oy + j * STEP;
            const d = Math.hypot(x - cx, y - cy);
            // The seal: a ring and a smaller ring, over a quiet lattice that breathes.
            let r = 1.3 + 0.5 * Math.sin(clock * 1.2 + i * 0.45 + j * 0.3);
            let fill = muted;
            const ring = Math.abs(d - R);
            const inner = Math.abs(d - R * 0.62);
            const seal = ring < STEP * 0.55 || inner < STEP * 0.5;
            if (ring < STEP * 0.55) {
              r = 4.2 - ring * 0.12;
              fill = light;
            } else if (inner < STEP * 0.5) {
              r = 2.6;
              fill = light;
            }
            const dp = Math.hypot(x - px, y - py);
            if (reach > 4 && dp < reach) {
              // Inside the circle: what is behind, a cross.
              const dx = x - px;
              const dy = y - py;
              const onCross =
                Math.abs(Math.abs(dx) - Math.abs(dy)) < STEP * 0.55 && Math.abs(dx) < reach * 0.62;
              const edge = 1 - dp / reach;
              r = onCross ? 4.2 * Math.min(1, edge * 3) : 1.1;
              fill = onCross ? accent : muted;
            }
            // Only the seal's dots fly in; the quiet lattice is simply there.
            const at = seal && asm < 1 ? gather(x, y, i * 97 + j) : { x, y };
            ctx.beginPath();
            ctx.arc(at.x, at.y, Math.max(0.6, r), 0, Math.PI * 2);
            ctx.globalAlpha = seal ? 0.25 + 0.75 * asm : 1;
            ctx.fillStyle = fill;
            ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
        if (reach > 4) {
          ctx.beginPath();
          ctx.arc(px, py, reach, 0, Math.PI * 2);
          ctx.strokeStyle = accent;
          ctx.globalAlpha = 0.5 * into;
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
        return;
      }
      // check: three layers that slide against each other.
      const mx = (ptr.x - 0.5) * 2 * into;
      const my = (ptr.y - 0.5) * 2 * into;
      const back = [6, 4];
      const mid = [16, 10];
      const front = [30, 18];
      const cols = Math.floor(w / (STEP * 1.2));
      const rows = Math.floor(h / (STEP * 1.2));
      for (let i = 0; i < cols; i++) {
        for (let j = 0; j < rows; j++) {
          const x = (i + 0.5) * (w / cols) + mx * (back[0] ?? 0);
          const y = (j + 0.5) * (h / rows) + my * (back[1] ?? 0);
          ctx.beginPath();
          ctx.arc(x, y, 1.2 + 0.4 * Math.sin(clock + i * 0.5 + j * 0.7), 0, Math.PI * 2);
          ctx.fillStyle = muted;
          ctx.fill();
        }
      }
      ctx.globalAlpha = 0.25 + 0.75 * asm;
      stamp.forEach((p, k) => {
        const at = gather(p.x, p.y, k + 1);
        ctx.beginPath();
        ctx.arc(at.x + mx * (mid[0] ?? 0), at.y + my * (mid[1] ?? 0), 3.4, 0, Math.PI * 2);
        ctx.fillStyle = light;
        ctx.fill();
      });
      tick.forEach((p, k) => {
        const at = gather(p.x, p.y, k + 301);
        ctx.beginPath();
        ctx.arc(at.x + mx * (front[0] ?? 0), at.y + my * (front[1] ?? 0), 5.2, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
      });
      ctx.globalAlpha = 1;
    };

    const host = cv.parentElement ?? cv;
    const move = (e: PointerEvent): void => {
      const r = cv.getBoundingClientRect();
      ptr = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
      target = 1;
    };
    const leave = (): void => {
      target = 0;
    };
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerleave", leave);
    const ro = new ResizeObserver(size);
    ro.observe(cv);
    size();
    const stop = animate(cv, (_now, dt) => {
      const secs = Math.min(dt, 64) / 1000;
      into += (target - into) * Math.min(1, secs * 5);
      const free = Math.min(secs, budget);
      budget -= free;
      clock += free + secs * into;
      // Nothing moved (no breath, no pointer, no scroll since the last frame): the frame is not drawn again.
      const state = clock + into * 1e3 + asm * 1e6;
      if (Math.abs(state - drawnAt) < 1e-4) return;
      drawnAt = state;
      draw();
    });
    // The dots gather as the card comes up the window, and scatter again if it is scrolled back down.
    const unfollow = prefersReducedMotion()
      ? () => {}
      : follow(cv, (box, vh) => {
          asm = ease(clamp01(enter(box.top, vh, 0.98, 0.5)));
        });
    if (prefersReducedMotion()) draw();
    return () => {
      stop();
      unfollow();
      ro.disconnect();
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
    };
  }, [kind]);
  return <canvas className="dr-canvas" ref={canvas} />;
}

/** Two ways in, each a card with a field of dots that answers the pointer. */
export function Doors() {
  const watch = watchRefusalLink(window.location.origin);
  return (
    <Sheet n="07" name="Try it" tone="amber" className="sheet-dr" labelledBy="dr-title" id="try-it">
      <div className="dr-in">
        <SectionHead
          lead={7}
          title={
            <span id="dr-title">
              Two things to try, <Key shape="loop">no wallet needed.</Key>
            </span>
          }
          text="Both are real pages of this site. Open one and watch your own device do the check."
        />
        <div className="dr-cards">
          <article className="dr-card pcard" data-rise="2">
            <div className="dr-art">
              <Figure kind="refuse" />
            </div>
            <h3 className="dr-title">Watch your device catch a lie.</h3>
            <p className="dr-text">
              Our server, the pool, is made to say one thing while the raw data says another. Your
              device says no.
            </p>
            {watch && (
              <p className="dr-action">
                <ButtonLink hosted href={watch.href}>
                  {watch.label} <Arrow />
                </ButtonLink>
                {watch.explain && <span className="dr-explain">{watch.explain}</span>}
                <Note aim="ul" className="dr-note">
                  watch your device say no
                </Note>
              </p>
            )}
          </article>
          <article className="dr-card pcard" data-rise="3">
            <div className="dr-art">
              <Figure kind="check" />
            </div>
            <h3 className="dr-title">Check a file yourself.</h3>
            <p className="dr-text">
              Open an audit pack, or paste a payout id or a transaction. Your own browser checks it
              against Stellar.
            </p>
            <p className="dr-action">
              <ButtonLink href="/verify" data-testid="try-check-file">
                Check a file <Arrow />
              </ButtonLink>
            </p>
          </article>
        </div>
      </div>
    </Sheet>
  );
}
