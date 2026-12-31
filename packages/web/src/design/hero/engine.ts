import { DESIGN_EVENT } from "../options.js";
import { heroBytes } from "./bytes.js";
import {
  CARD_SPREAD,
  cardState,
  clamp01,
  ease,
  follow,
  GATHER_SPREAD,
  lerp,
  PHASES,
  progressOf,
  segment,
  sentenceOpacity,
  subState,
  wordState,
} from "./timeline.js";

/**
 * The hero's engine: it reads the scroll position, moves the few real HTML parts of the first
 * screen with transform and opacity, and draws the field of bytes on one canvas. Nothing here
 * touches layout in a frame: the geometry is measured when the window, the fonts or the choices
 * change, never while it plays.
 *
 * The field has one unit for every bit (points) or every hex digit (characters) of the reference
 * payout's real signed bytes, so what is drawn is what was signed. Each unit has a home on a quiet
 * lattice, a place in the sentence those bytes say, and a place in the card's rectangle, and its
 * position is a function of the timeline alone.
 */

/** When the hero is shown as a plain page: the person asked for no motion, or the window is too short to pin. */
export const STATIC_QUERY = "(prefers-reduced-motion: reduce), (max-height: 34rem)";

export interface HeroParts {
  readonly track: HTMLElement;
  readonly stage: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly words: readonly HTMLElement[];
  readonly sub: HTMLElement;
  readonly sentence: HTMLElement;
  readonly lines: readonly HTMLElement[];
  readonly card: HTMLElement;
  readonly actions: HTMLElement;
}

type Field = "points" | "characters";

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** A small seeded generator, so a field is the same field every time it is built. */
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rgbOf(value: string, fallback: Rgb): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  if (!m?.[1]) return fallback;
  const n = Number.parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** The place of an element inside the stage, from the offsets of the boxes between them (a transform does not move these). */
function placeIn(
  el: HTMLElement,
  stage: HTMLElement,
): { x: number; y: number; w: number; h: number } {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = el;
  while (node && node !== stage) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return { x, y, w: el.offsetWidth, h: el.offsetHeight };
}

interface Units {
  readonly n: number;
  readonly field: Field;
  /** Lattice home, sentence place, card place, flow vector, arc, two delays, intro delay, base brightness (0 to 1). */
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly sx: Float32Array;
  readonly sy: Float32Array;
  readonly cx: Float32Array;
  readonly cy: Float32Array;
  readonly rx: Float32Array;
  readonly ry: Float32Array;
  readonly arc: Float32Array;
  readonly d1: Float32Array;
  readonly d2: Float32Array;
  readonly di: Float32Array;
  readonly ph: Float32Array;
  readonly base: Float32Array;
  /** The nibble a character shows (characters only). */
  readonly glyph: Uint8Array;
  /** 1 when the unit has a letter of the sentence to go to; the rest go to dust and are gone before the sentence is. */
  readonly takes: Uint8Array;
}

interface Geometry {
  readonly w: number;
  readonly h: number;
  readonly dpr: number;
  readonly phone: boolean;
  readonly start: number;
  readonly pinned: number;
  readonly units: Units;
  readonly cardRise: number;
  readonly lift: number;
}

const ALPHA_BINS = 10;

export function startHero(parts: HeroParts): { destroy(): void } {
  const { track, stage, canvas } = parts;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { destroy() {} };
  const media = window.matchMedia(STATIC_QUERY);
  const bytes = heroBytes();
  const root = document.documentElement;

  let geo: Geometry | undefined;
  let ink: Rgb = { r: 239, g: 232, b: 218 };
  let atlas: HTMLCanvasElement | undefined;
  let atlasCell = 0;
  let shown = 0;
  let target = 0;
  let last = 0;
  let intro0 = 0;
  let visible = false;
  let raf = 0;
  let destroyed = false;
  let stillSettled = false;
  const written = new WeakMap<HTMLElement, string>();

  const fieldKind = (): Field =>
    root.getAttribute("data-d-field") === "characters" ? "characters" : "points";

  /** Writes a style only when it changed: the frame does no work for what stood still. */
  function put(el: HTMLElement, opacity: number, y: number): void {
    const o = opacity >= 0.999 ? "1" : opacity <= 0.001 ? "0" : opacity.toFixed(3);
    const key = `${o}|${y.toFixed(1)}`;
    if (written.get(el) === key) return;
    written.set(el, key);
    el.style.opacity = o;
    el.style.transform = y === 0 ? "" : `translate3d(0, ${y.toFixed(1)}px, 0)`;
  }

  function clearInline(): void {
    for (const el of [...parts.words, parts.sub, parts.sentence, parts.card]) {
      el.style.opacity = "";
      el.style.transform = "";
      written.delete(el);
    }
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }

  function readColours(): void {
    const css = getComputedStyle(root);
    ink = rgbOf(css.getPropertyValue("--ink"), ink);
  }

  /** The glyphs of the hex digits, drawn once in the ink colour, so a frame copies them instead of setting type. */
  function buildAtlas(fontPx: number, dpr: number): void {
    const css = getComputedStyle(root);
    const family = css.getPropertyValue("--font-mono").trim() || "monospace";
    const cell = Math.ceil(fontPx * 1.5 * dpr);
    atlasCell = cell;
    const a = document.createElement("canvas");
    a.width = cell * 16;
    a.height = cell;
    const c = a.getContext("2d");
    if (!c) return;
    c.fillStyle = `rgb(${ink.r}, ${ink.g}, ${ink.b})`;
    c.font = `500 ${fontPx * dpr}px ${family}`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    for (let v = 0; v < 16; v++)
      c.fillText(v.toString(16), cell * v + cell / 2, cell / 2 + dpr * 0.5);
    atlas = a;
  }

  /** Everything that depends on the size of the stage, the fonts and the field: measured here, never in a frame. */
  function measure(): void {
    if (destroyed || media.matches) return;
    readColours();
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (w < 10 || h < 10) return;
    // The middle of the stage ends where the links begin, whatever they come to in this window.
    const room = Math.ceil(h - placeIn(parts.actions, stage).y + 14);
    if (stage.style.getPropertyValue("--actions-h") !== `${room}px`) {
      stage.style.setProperty("--actions-h", `${room}px`);
    }
    const phone = w < 640;
    const field = fieldKind();
    // Points are one or two device pixels wide, so a lighter canvas costs them nothing; glyphs want more.
    const cap = field === "points" ? (phone ? 1.25 : 1.5) : phone ? 1.5 : 2;
    const dpr = Math.min(window.devicePixelRatio || 1, cap);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const rand = mulberry(0x5eed1234);

    // How many units: every bit or every hex digit on a laptop, fewer on a phone, spread evenly through the bytes.
    const full = field === "points" ? bytes.length * 8 : bytes.length * 2;
    const most = field === "points" ? (phone ? 3200 : 9936) : phone ? 1000 : 2444;
    const n = Math.min(full, most);
    const index = (i: number): number => (n === full ? i : Math.floor((i * full) / n));

    const hx = new Float32Array(n);
    const hy = new Float32Array(n);
    const sx = new Float32Array(n);
    const sy = new Float32Array(n);
    const cx = new Float32Array(n);
    const cy = new Float32Array(n);
    const rx = new Float32Array(n);
    const ry = new Float32Array(n);
    const arc = new Float32Array(n);
    const d1 = new Float32Array(n);
    const d2 = new Float32Array(n);
    const di = new Float32Array(n);
    const ph = new Float32Array(n);
    const base = new Float32Array(n);
    const glyph = new Uint8Array(n);
    const takes = new Uint8Array(n);

    // The quiet lattice, read left to right and top to bottom in the order of the bytes.
    const pitch = Math.sqrt((w * h) / n);
    const cols = Math.max(1, Math.round(w / pitch));
    const rows = Math.ceil(n / cols);
    const cellW = w / cols;
    const cellH = Math.min(h / rows, cellW * 1.35);
    const top = (h - rows * cellH) / 2;
    const fontPx = field === "characters" ? Math.max(8, Math.min(13, Math.round(cellW * 0.46))) : 0;
    for (let i = 0; i < n; i++) {
      const at = index(i);
      const col = i % cols;
      const row = (i / cols) | 0;
      hx[i] = (col + 0.5) * cellW;
      hy[i] = top + (row + 0.5) * cellH;
      if (field === "points") {
        const bit = ((bytes[at >> 3] ?? 0) >> (7 - (at & 7))) & 1;
        base[i] = bit ? 0.62 : 0.2;
      } else {
        const byte = bytes[at >> 1] ?? 0;
        const nib = at & 1 ? byte & 15 : byte >> 4;
        glyph[i] = nib;
        base[i] = 0.17 + 0.36 * (nib / 15);
      }
      rx[i] = rand() * 2 - 1;
      ry[i] = rand() * 2 - 1;
      arc[i] = (rand() * 2 - 1) * 0.5;
      d1[i] = rand();
      d2[i] = rand();
      di[i] = Math.min(1, (hy[i] ?? 0) / h + rand() * 0.25);
      ph[i] = rand() * Math.PI * 2;
    }

    // The sentence: its lines, as the page sets them, drawn on a scratch canvas to find the pixels of the letters.
    const scratch = document.createElement("canvas");
    scratch.width = w;
    scratch.height = h;
    const sc = scratch.getContext("2d", { willReadFrequently: true });
    const spots: number[] = [];
    if (sc) {
      sc.fillStyle = "#fff";
      sc.textBaseline = "alphabetic";
      for (const line of parts.lines) {
        const cs = getComputedStyle(line);
        const place = placeIn(line, stage);
        sc.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        if ("letterSpacing" in sc)
          (sc as unknown as { letterSpacing: string }).letterSpacing =
            cs.letterSpacing === "normal" ? "0px" : cs.letterSpacing;
        const text =
          cs.textTransform === "uppercase"
            ? (line.textContent ?? "").toUpperCase()
            : (line.textContent ?? "");
        const m = sc.measureText(text);
        const asc = m.fontBoundingBoxAscent ?? place.h * 0.8;
        const desc = m.fontBoundingBoxDescent ?? place.h * 0.2;
        sc.fillText(text, place.x, place.y + (place.h - (asc + desc)) / 2 + asc);
      }
      const data = sc.getImageData(0, 0, w, h).data;
      const stride = field === "points" ? 1 : Math.max(3, Math.round(cellW * 0.42));
      for (let y = 0; y < h; y += stride) {
        for (let x = 0; x < w; x += stride) {
          if ((data[(y * w + x) * 4 + 3] ?? 0) > 120) spots.push(x, y);
        }
      }
    }
    const spotCount = spots.length / 2;
    // A seeded shuffle, so the letters are filled evenly and the same way each time.
    const order = new Uint32Array(spotCount);
    for (let i = 0; i < spotCount; i++) order[i] = i;
    for (let i = spotCount - 1; i > 0; i--) {
      const j = (rand() * (i + 1)) | 0;
      const t = order[i] ?? 0;
      order[i] = order[j] ?? 0;
      order[j] = t;
    }
    const taking = Math.min(n, spotCount);
    // Units that take a letter are spread through the field, not the first ones: a stride through the bytes.
    for (let i = 0; i < n; i++) {
      const k = Math.floor((i * taking) / n);
      const wanted = Math.floor(((i + 1) * taking) / n) > k;
      if (wanted && k < taking) {
        const s = order[k] ?? 0;
        sx[i] = (spots[s * 2] ?? 0) + (rand() - 0.5) * (field === "points" ? 0.9 : 1.6);
        sy[i] = (spots[s * 2 + 1] ?? 0) + (rand() - 0.5) * (field === "points" ? 0.9 : 1.6);
        takes[i] = 1;
      } else {
        sx[i] = (hx[i] ?? 0) + (rx[i] ?? 0) * w * 0.5;
        sy[i] = (hy[i] ?? 0) + (ry[i] ?? 0) * h * 0.5;
      }
    }

    // The card: where its rectangle is, and a place in it for each unit.
    const card = placeIn(parts.card, stage);
    for (let i = 0; i < n; i++) {
      cx[i] = card.x + rand() * card.w;
      cy[i] = card.y + rand() * card.h;
    }

    const trackTop = track.getBoundingClientRect().top + window.scrollY;
    const pinTop = Number.parseFloat(getComputedStyle(stage).top) || 0;
    geo = {
      w,
      h,
      dpr,
      phone,
      start: trackTop - pinTop,
      pinned: track.offsetHeight - h,
      cardRise: Math.min(28, h * 0.035),
      lift: Math.min(h * 0.14, 130),
      units: { n, field, hx, hy, sx, sy, cx, cy, rx, ry, arc, d1, d2, di, ph, base, glyph, takes },
    };
    if (field === "characters") buildAtlas(fontPx, dpr);
    stillSettled = false;
    if (!intro0) intro0 = performance.now();
  }

  /**
   * The share of the units a frame draws, 1 at first. When the frames of a scroll keep coming later than
   * they should, the share steps down (to a floor that still reads as the same field) and stays there,
   * so a slow device sees a lighter field and a smooth film instead of the full field and a stutter.
   */
  let quality = 1;
  let qualityShown = 1;
  let slow = 0;
  function watch(dt: number, work: number): void {
    // A frame that took long to arrive, or long to make, while the picture was moving.
    if (dt > 24 || work > 11) slow += 1;
    else slow = Math.max(0, slow - 0.25);
    if (slow >= 6 && quality > 0.3) {
      quality = Math.max(0.3, quality * 0.78);
      slow = 0;
    }
  }

  let X = new Float32Array(0);
  let Y = new Float32Array(0);
  let order = new Uint32Array(0);
  let binOf = new Uint8Array(0);

  function draw(now: number): void {
    if (!geo || !ctx) return;
    const { units: u, w, h, dpr } = geo;
    const n = u.n;
    if (X.length < n) {
      X = new Float32Array(n);
      Y = new Float32Array(n);
      order = new Uint32Array(n);
      binOf = new Uint8Array(n);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (shown >= 0.995) return;
    const intro = clamp01((now - intro0) / 1300);
    const wobble = shown * 14;
    const cxs = w / 2;
    const cys = h / 2;
    const rmax = Math.hypot(cxs, cys);
    const spread = Math.min(w, h) * 0.2;
    const isPoints = u.field === "points";
    const counts = new Uint32Array(ALPHA_BINS + 1);
    const p = shown;
    const scatter = ease(segment(p, PHASES.scatter[0], PHASES.scatter[1]));
    const gatherLen = PHASES.gather[1] - PHASES.gather[0] - GATHER_SPREAD;
    const cardLen = PHASES.toCard[1] - PHASES.toCard[0] - CARD_SPREAD;
    // The share steps down on a slow device, and the units that stand aside fade out over a few frames.
    qualityShown += (quality - qualityShown) * 0.08;
    if (Math.abs(quality - qualityShown) < 0.002) qualityShown = quality;
    const keep = qualityShown;
    let live = 0;
    for (let i = 0; i < n; i++) {
      // Slower devices draw a share of the units (spread evenly through the bytes), the rest stand aside.
      const rank = (i * 0.6180339887498949) % 1;
      const soft = clamp01((keep - rank) * 10);
      if (soft <= 0) {
        binOf[i] = 0;
        counts[0] = (counts[0] ?? 0) + 1;
        continue;
      }
      const d1 = u.d1[i] ?? 0;
      const d2 = u.d2[i] ?? 0;
      const g0 = PHASES.gather[0] + GATHER_SPREAD * d1;
      const gather = p <= g0 ? 0 : ease(segment(p, g0, g0 + gatherLen));
      const c0 = PHASES.toCard[0] + CARD_SPREAD * d2;
      const toCard = p <= c0 ? 0 : ease(segment(p, c0, c0 + cardLen));
      const fade = segment(p, 0.88 + 0.06 * d2, 0.99);
      const homeX = u.hx[i] ?? 0;
      const homeY = u.hy[i] ?? 0;
      // Breaks apart: a slow swirl about the middle, larger at the centre, and a scatter of its own.
      const dx = homeX - cxs;
      const dy = homeY - cys;
      const drift = scatter * (1 - gather);
      let x: number;
      let y: number;
      if (scatter === 0) {
        x = homeX;
        y = homeY;
      } else {
        const r = Math.hypot(dx, dy) / rmax;
        const ang = scatter * 0.9 * (1 - r) ** 1.4;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const phase = u.ph[i] ?? 0;
        const flow = drift * spread;
        // The drift is a function of the scroll alone, so the film runs backward exactly as it ran forward.
        x = cxs + dx * ca - dy * sa + (u.rx[i] ?? 0) * flow + Math.sin(wobble + phase) * 10 * drift;
        y =
          cys +
          dx * sa +
          dy * ca +
          (u.ry[i] ?? 0) * flow +
          Math.cos(wobble * 0.85 + phase * 1.3) * 8 * drift;
      }
      // Gathers: along a curve, not a straight line.
      if (gather > 0) {
        const arc = Math.sin(Math.PI * gather) * (u.arc[i] ?? 0);
        const tx = u.sx[i] ?? 0;
        const ty = u.sy[i] ?? 0;
        const nx = -(ty - y);
        const ny = tx - x;
        x = lerp(x, tx, gather) + nx * arc * 0.35;
        y = lerp(y, ty, gather) + ny * arc * 0.35;
      }
      // Leaves the letters for the card.
      if (toCard > 0) {
        const arc = Math.sin(Math.PI * toCard) * (u.arc[i] ?? 0);
        const tx = u.cx[i] ?? 0;
        const ty = u.cy[i] ?? 0;
        const nx = -(ty - y);
        const ny = tx - x;
        x = lerp(x, tx, toCard) + nx * arc * 0.3;
        y = lerp(y, ty, toCard) + ny * arc * 0.3;
      }
      let a = u.base[i] ?? 0.3;
      // The field draws in, top to bottom, when the page opens.
      if (intro < 1) a *= clamp01(intro * 1.7 - (u.di[i] ?? 0) * 0.7);
      // A unit with no letter to go to fades while the others gather.
      if (!u.takes[i]) a *= 1 - gather;
      else a *= lerp(1, 1.45, gather);
      a *= (1 - fade) * soft;
      const b = Math.min(ALPHA_BINS, Math.round(a * ALPHA_BINS));
      X[i] = x * dpr;
      Y[i] = y * dpr;
      binOf[i] = b;
      counts[b] = (counts[b] ?? 0) + 1;
      if (b > 0) live++;
    }
    if (live === 0) return;
    // A counting sort by brightness: one fill style per level, never one per unit.
    const starts = new Uint32Array(ALPHA_BINS + 2);
    for (let b = 0; b <= ALPHA_BINS; b++) starts[b + 1] = (starts[b] ?? 0) + (counts[b] ?? 0);
    const cursor = starts.slice();
    for (let i = 0; i < n; i++) {
      const b = binOf[i] ?? 0;
      order[cursor[b] ?? 0] = i;
      cursor[b] = (cursor[b] ?? 0) + 1;
    }
    // Drawn in device pixels on whole pixels: a square on the pixel grid is a plain fill, with no edge to smooth.
    const size = Math.max(2, Math.round(1.5 * dpr));
    const half = size >> 1;
    const cellHalf = atlasCell >> 1;
    for (let b = 1; b <= ALPHA_BINS; b++) {
      const from = starts[b] ?? 0;
      const to = starts[b + 1] ?? 0;
      if (to === from) continue;
      const alpha = Math.min(1, b / ALPHA_BINS);
      if (isPoints) {
        ctx.fillStyle = `rgba(${ink.r}, ${ink.g}, ${ink.b}, ${alpha.toFixed(3)})`;
        for (let k = from; k < to; k++) {
          const i = order[k] ?? 0;
          ctx.fillRect(Math.round(X[i] ?? 0) - half, Math.round(Y[i] ?? 0) - half, size, size);
        }
      } else if (atlas) {
        ctx.globalAlpha = alpha;
        for (let k = from; k < to; k++) {
          const i = order[k] ?? 0;
          ctx.drawImage(
            atlas,
            (u.glyph[i] ?? 0) * atlasCell,
            0,
            atlasCell,
            atlasCell,
            Math.round(X[i] ?? 0) - cellHalf,
            Math.round(Y[i] ?? 0) - cellHalf,
            atlasCell,
            atlasCell,
          );
        }
        ctx.globalAlpha = 1;
      }
    }
  }

  function applyDom(p: number): void {
    if (!geo) return;
    const n = parts.words.length;
    parts.words.forEach((el, i) => {
      const s = wordState(p, i, n, geo?.lift ?? 80);
      put(el, s.opacity, s.y);
    });
    const sub = subState(p, (geo.lift ?? 80) * 0.7);
    put(parts.sub, sub.opacity, sub.y);
    put(parts.sentence, sentenceOpacity(p), 0);
    const c = cardState(p, geo.cardRise);
    put(parts.card, c.opacity, c.y);
    parts.card.style.pointerEvents = c.opacity < 0.6 ? "none" : "";
  }

  function frame(now: number): void {
    raf = 0;
    if (destroyed || media.matches) return;
    if (!geo) {
      measure();
      if (!geo) {
        raf = requestAnimationFrame(frame);
        return;
      }
    }
    const dt = last === 0 ? 16 : Math.min(64, now - last);
    last = now;
    target = progressOf(window.scrollY, geo.start, geo.pinned, geo.h);
    const before = shown;
    shown = follow(shown, target, dt);
    const moving = shown !== before || shown !== target;
    const intro = now - intro0 < 1500;
    if (moving || intro || !stillSettled) {
      const began = performance.now();
      applyDom(shown);
      draw(now);
      stillSettled = !moving && !intro;
      if (moving) watch(dt, performance.now() - began);
    }
    if (visible) raf = requestAnimationFrame(frame);
  }

  function wake(): void {
    if (!raf && visible && !destroyed && !media.matches) {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  }

  const io = new IntersectionObserver(
    (entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible) wake();
      else if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    },
    { threshold: 0 },
  );
  io.observe(track);

  let measuring = 0;
  const later = (): void => {
    if (measuring) return;
    measuring = requestAnimationFrame(() => {
      measuring = 0;
      measure();
      last = 0;
      wake();
    });
  };
  const ro = new ResizeObserver(later);
  ro.observe(stage);
  ro.observe(parts.actions);
  const onFonts = (): void => later();
  document.fonts?.addEventListener("loadingdone", onFonts);
  void document.fonts?.ready.then(later);
  const onDesign = (): void => {
    // A new palette or pairing: let its fonts arrive, then measure and draw again.
    void document.fonts?.ready.then(() => setTimeout(later, 60));
    later();
  };
  window.addEventListener(DESIGN_EVENT, onDesign);
  const onMedia = (): void => {
    if (media.matches) {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      clearInline();
    } else {
      later();
    }
  };
  media.addEventListener("change", onMedia);

  // A keyboard user who reaches the card before the film has shown it is taken to the end of the film.
  const onFocus = (e: FocusEvent): void => {
    if (!geo || media.matches) return;
    if (parts.card.contains(e.target as Node) && shown < 0.9) {
      window.scrollTo({ top: geo.start + geo.pinned - geo.h * 0.2, behavior: "auto" });
    }
  };
  parts.card.addEventListener("focusin", onFocus);

  measure();
  wake();

  return {
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      if (measuring) cancelAnimationFrame(measuring);
      io.disconnect();
      ro.disconnect();
      document.fonts?.removeEventListener("loadingdone", onFonts);
      window.removeEventListener(DESIGN_EVENT, onDesign);
      media.removeEventListener("change", onMedia);
      parts.card.removeEventListener("focusin", onFocus);
      clearInline();
    },
  };
}
