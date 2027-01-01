import { heroBytes } from "../hero/bytes.js";
import {
  type Atlas,
  buildAtlas,
  FIELD_LEVELS,
  FieldBlitter,
  mulberry,
  type Rgb,
  rgbOf,
} from "../hero/engine.js";
import { animate, clamp01, ease, follow, prefersReducedMotion, segment } from "./frame.js";

/**
 * The hero's field of bytes, back across the close. It is the same field: the reference payout's own
 * signed bytes, one small hex digit for every nibble, drawn from the same glyph atlas by the same
 * painter as the film (both live in `hero/engine.ts`). Here it lies across the whole section behind
 * the headline. As the section arrives the digits drift in from the sides and settle into their rows
 * (a function of the scroll position, so it runs backwards on the way up), then each keeps a slow,
 * quiet life of its own: a small drift about its place, and a soft band of light that crosses the
 * field. The text of the close is kept clear (the headline is dimmed behind, the rest is parted
 * around), and the frame loop only ticks while the section is on screen, so a hidden tab or a
 * section scrolled far away costs nothing. With reduced motion one still frame, settled, is drawn.
 */

/** How far from a block of text a digit is dimmed to nothing, in pixels. */
const FEATHER = 34;
/** How far the settled digit wanders about its place, in pixels. */
const WANDER = 3.2;

interface Keep {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly soft: boolean;
}

interface Field {
  readonly n: number;
  readonly w: number;
  readonly h: number;
  readonly dpr: number;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly rx: Float32Array;
  readonly ry: Float32Array;
  readonly late: Float32Array;
  readonly ph: Float32Array;
  readonly pace: Float32Array;
  readonly base: Float32Array;
  readonly clear: Float32Array;
  readonly q: Uint8Array;
}

export interface ClosingFieldParts {
  /** The box the field lies across (the sheet): the canvas fills it, edge to edge, and is sized to it here. */
  readonly stage: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  /** Text the field parts around (the lead, the buttons, the note). */
  readonly clearOf: readonly HTMLElement[];
  /** The headline: the field is dimmed behind it, not removed. */
  readonly behind: readonly HTMLElement[];
}

export function startClosingField(parts: ClosingFieldParts): { destroy(): void } {
  const { stage, canvas } = parts;
  const context = canvas.getContext("2d");
  if (!context) return { destroy() {} };
  const ctx: CanvasRenderingContext2D = context;
  const bytes = heroBytes();
  const blitter = new FieldBlitter();
  const still = prefersReducedMotion();
  let field: Field | undefined;
  let atlas: Atlas | undefined;
  let arrive = still ? 1 : 0;
  let destroyed = false;
  let drawn = "";

  function measure(): void {
    if (destroyed) return;
    const box = stage.getBoundingClientRect();
    const w = Math.round(stage.clientWidth);
    const h = Math.round(stage.clientHeight);
    if (w < 10 || h < 10) return;
    const phone = w < 640;
    const dpr = Math.min(window.devicePixelRatio || 1, phone ? 1.5 : 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.imageSmoothingEnabled = false;

    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent");
    const ink: Rgb = rgbOf(accent, { r: 31, g: 58, b: 156 });
    const full = bytes.length * 2;
    const n = phone ? 520 : 1500;
    const nibble = (at: number): number => {
      const k = ((at % full) + full) % full;
      const byte = bytes[k >> 1] ?? 0;
      return k & 1 ? byte & 15 : byte >> 4;
    };
    const rand = mulberry(0xc105e5);
    const cellW = Math.sqrt((w * h) / n);
    const cols = Math.max(1, Math.round(w / cellW));
    const rows = Math.ceil(n / cols);
    const stepX = w / cols;
    const stepY = h / rows;
    atlas = buildAtlas(ink, Math.max(9, Math.min(13, Math.round(stepX * 0.42))), dpr) ?? atlas;

    // What the field keeps clear of, in the stage's own coordinates.
    const keeps: Keep[] = [];
    const add = (el: HTMLElement, soft: boolean, margin: number): void => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      keeps.push({
        x0: r.left - box.left - margin,
        y0: r.top - box.top - margin,
        x1: r.right - box.left + margin,
        y1: r.bottom - box.top + margin,
        soft,
      });
    };
    for (const el of parts.clearOf) add(el, false, 8);
    for (const el of parts.behind) add(el, true, 10);

    const hx = new Float32Array(n);
    const hy = new Float32Array(n);
    const rx = new Float32Array(n);
    const ry = new Float32Array(n);
    const late = new Float32Array(n);
    const ph = new Float32Array(n);
    const pace = new Float32Array(n);
    const base = new Float32Array(n);
    const clear = new Float32Array(n);
    const q = new Uint8Array(n);
    const rmax = Math.hypot(w / 2, h / 2);
    for (let i = 0; i < n; i++) {
      const x = ((i % cols) + 0.5) * stepX;
      const y = (((i / cols) | 0) + 0.5) * stepY;
      const nib = nibble(Math.floor((i * full) / n));
      hx[i] = x;
      hy[i] = y;
      q[i] = nib;
      base[i] = 0.36 + 0.44 * (nib / 15);
      // They come in from the sides, the middle first.
      const side = x < w / 2 ? -1 : 1;
      rx[i] = side * (0.25 + rand() * 0.75) * w * 0.35;
      ry[i] = (rand() * 2 - 1) * h * 0.25;
      late[i] = clamp01((Math.hypot(x - w / 2, y - h / 2) / rmax) * 0.55 + rand() * 0.45);
      ph[i] = rand() * Math.PI * 2;
      pace[i] = 0.6 + rand() * 0.8;
      let m = 1;
      for (const k of keeps) {
        const ex = Math.max(k.x0 - x, 0, x - k.x1);
        const ey = Math.max(k.y0 - y, 0, y - k.y1);
        const d = Math.hypot(ex, ey);
        if (k.soft) m *= 0.3 + 0.7 * clamp01(d / 70);
        else m *= clamp01(d / FEATHER);
      }
      clear[i] = m;
    }
    blitter.ensure(n);
    field = { n, w, h, dpr, hx, hy, rx, ry, late, ph, pace, base, clear, q };
    drawn = "";
  }

  function draw(now: number): void {
    if (!field || !atlas) return;
    const { n, w, h, dpr, hx, hy, rx, ry, late, ph, pace, base, clear, q } = field;
    const t = still ? 0 : now / 1000;
    const key = still ? `${w}x${h}` : "";
    if (still && drawn === key) return;
    drawn = key;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    blitter.begin(n);
    for (let i = 0; i < n; i++) {
      const d = late[i] ?? 0;
      const s = ease(segment(arrive, d * 0.5, d * 0.5 + 0.5));
      if (s <= 0.01) {
        blitter.put(i, 0, 0, 0);
        continue;
      }
      const away = 1 - s;
      let x = (hx[i] ?? 0) + (rx[i] ?? 0) * away * away;
      let y = (hy[i] ?? 0) + (ry[i] ?? 0) * away * away;
      let a = (base[i] ?? 0.3) * (clear[i] ?? 1) * s;
      if (!still) {
        const p = ph[i] ?? 0;
        const sp = pace[i] ?? 1;
        x += Math.sin(t * 0.33 * sp + p) * WANDER * s;
        y += Math.cos(t * 0.27 * sp + p * 1.3) * WANDER * s;
        // A soft band of light that crosses the field, slowly, and a small shimmer of each digit.
        const band = Math.sin((x * 0.0042 + y * 0.0031) * 1.0 - t * 0.55);
        a *= 0.8 + 0.2 * band + 0.06 * Math.sin(t * 0.9 * sp + p * 2);
      }
      blitter.put(
        i,
        x * dpr,
        y * dpr,
        Math.min(FIELD_LEVELS, Math.max(0, Math.round(a * FIELD_LEVELS))),
      );
    }
    if (blitter.live === 0) return;
    blitter.paint(ctx, atlas, q, n, canvas.width, canvas.height);
  }

  measure();
  const stops: (() => void)[] = [];
  const watch = new ResizeObserver(() => {
    measure();
    if (still) draw(0);
  });
  watch.observe(stage);
  // The fonts and the arrival of the text move the blocks the field keeps clear of: measure once more when they settle.
  void document.fonts?.ready.then(() => {
    measure();
    if (still) draw(0);
  });
  const settle = window.setTimeout(() => {
    measure();
    if (still) draw(0);
  }, 1400);
  if (still) {
    draw(0);
  } else {
    stops.push(
      follow(stage, (box, vh) => {
        // 0 while the section's top is still below the window's lower part, 1 once it has come most of the way up.
        arrive = clamp01((vh * 0.95 - box.top) / (vh * 0.8));
      }),
      animate(stage, (now) => draw(now)),
    );
  }
  return {
    destroy() {
      destroyed = true;
      window.clearTimeout(settle);
      watch.disconnect();
      for (const stop of stops) stop();
    },
  };
}
