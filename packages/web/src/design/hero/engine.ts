import { heroBytes } from "./bytes.js";
import {
  CARD_SPREAD,
  CHAPTERS,
  camera,
  captionOpacity,
  cardState,
  carriedStamp,
  chapterOpacity,
  clamp01,
  ease,
  fieldLevel,
  fieldVisible,
  follow,
  GATHER_SPREAD,
  lerp,
  lookalikeShown,
  PHASES,
  progressOf,
  reasonOpacity,
  refusedStamp,
  segment,
  sentenceState,
  skipOpacity,
  strikeAmount,
  subState,
  wordState,
} from "./timeline.js";

/**
 * The hero's engine: it reads the scroll position, moves the real HTML parts of the first screen
 * with transform and opacity, and draws the field of bytes on one canvas. Nothing here touches
 * layout in a frame: the geometry is measured when the window, the fonts or the card change,
 * never while it plays.
 *
 * The field is made from the reference payout's real signed bytes, one small hex digit for every
 * nibble. Each unit has a home in the field, a place in the letters of the sentence those bytes
 * say, and a place on the outline of the card, and its position is a function of the timeline
 * alone. Whatever text a person has to read is kept clear of the field: units part around it and
 * fade as they come near (see `keeps`).
 *
 * A frame allocates nothing: every array it needs is made when the geometry is measured, and the
 * digits are copied from one small atlas, drawn once, in as few steps as a canvas allows (one
 * copy per digit, sorted into ten brightness levels so the alpha is set ten times, not thousands).
 */

/** When the hero is shown as a plain page: the person asked for no motion, or the window is too short to pin. */
export const STATIC_QUERY = "(prefers-reduced-motion: reduce), (max-height: 34rem)";

export interface HeroParts {
  readonly track: HTMLElement;
  readonly stage: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly words: readonly HTMLElement[];
  readonly headline: HTMLElement;
  readonly sub: HTMLElement;
  readonly chapters: readonly HTMLElement[];
  readonly chapterBox: HTMLElement;
  readonly skip: HTMLElement;
  readonly sentence: HTMLElement;
  readonly lines: readonly HTMLElement[];
  readonly strikes: readonly HTMLElement[];
  readonly endTrue: HTMLElement;
  readonly endLie: HTMLElement;
  readonly refused: HTMLElement;
  readonly reason: HTMLElement;
  readonly carried: HTMLElement;
  readonly caption: HTMLElement;
  readonly card: HTMLElement;
  readonly actions: HTMLElement;
}

export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** A small seeded generator, so a field is the same field every time it is built. */
export function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rgbOf(value: string, fallback: Rgb): Rgb {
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
  /** Home in the field, place in the sentence, place on the card's outline, flow vector, arc, delays, brightness. */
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
  /** Where the unit is from the middle of the stage (home minus the middle), and how strongly the swirl takes it. */
  readonly ox: Float32Array;
  readonly oy: Float32Array;
  readonly swirl: Float32Array;
  /** Where the unit ranks when the field is thinned (0 to 1: the lowest go first). */
  readonly rank: Float32Array;
  /** The hex digit it shows (0 to 15). */
  readonly q: Uint8Array;
  readonly takes: Uint8Array;
}

/** A rectangle of text the field keeps clear of: it parts around it, and fades as it comes near. */
interface Keep {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  /** Soft: the unit is dimmed over it (the big headline), not removed. */
  readonly soft: boolean;
  readonly key: HTMLElement;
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
  readonly keeps: readonly Keep[];
  /** The sentence is gone by the time the card is there: in a narrow window there is not room for both. */
  readonly leaves: boolean;
}

/** One glyph cell of the atlas: the smallest box that holds every digit's ink, and where it sits from the unit's centre. */
export interface Atlas {
  readonly image: HTMLCanvasElement;
  readonly cw: number;
  readonly ch: number;
  /** From the unit's device pixel position to the top left of the cell it is copied into. */
  readonly offX: number;
  readonly offY: number;
}

const ALPHA_BINS = 10;

/**
 * The glyphs of the sixteen hex digits, drawn once in the ink colour into an atlas whose cell is
 * the smallest box that holds the ink of every digit, so a frame copies a few dozen pixels per
 * unit instead of a cell cut for the font's whole em box. Where a digit sits against the unit's
 * centre is exactly where it sat before the cell was cut down, so nothing on the screen moves.
 * The hero's field and the closing's field both draw from an atlas made here.
 */
export function buildAtlas(ink: Rgb, fontPx: number, dpr: number): Atlas | undefined {
  const family =
    getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() ||
    "monospace";
  const cell = Math.ceil(fontPx * 1.5 * dpr);
  const wide = document.createElement("canvas");
  wide.width = cell * 16;
  wide.height = cell;
  const c = wide.getContext("2d", { willReadFrequently: true });
  if (!c) return undefined;
  c.fillStyle = `rgb(${ink.r}, ${ink.g}, ${ink.b})`;
  c.font = `500 ${fontPx * dpr}px ${family}`;
  c.textAlign = "center";
  c.textBaseline = "middle";
  for (let v = 0; v < 16; v++)
    c.fillText(v.toString(16), cell * v + cell / 2, cell / 2 + dpr * 0.5);
  // The ink of all sixteen, found by reading the alpha back once.
  const pixels = c.getImageData(0, 0, wide.width, cell).data;
  let x0 = cell;
  let x1 = -1;
  let y0 = cell;
  let y1 = -1;
  for (let v = 0; v < 16; v++) {
    for (let y = 0; y < cell; y++) {
      for (let x = 0; x < cell; x++) {
        if ((pixels[(y * wide.width + v * cell + x) * 4 + 3] ?? 0) === 0) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0 || y1 < y0) return undefined;
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const tight = document.createElement("canvas");
  tight.width = cw * 16;
  tight.height = ch;
  const t = tight.getContext("2d");
  if (!t) return undefined;
  for (let v = 0; v < 16; v++) t.drawImage(wide, v * cell + x0, y0, cw, ch, v * cw, 0, cw, ch);
  return { image: tight, cw, ch, offX: x0 - (cell >> 1), offY: y0 - (cell >> 1) };
}

/**
 * Paints units from an atlas as cheaply as a canvas allows: a frame gives every unit its device
 * pixel place and a brightness level (0 to 10), then `paint` sorts them into the ten levels by a
 * counting sort, so the alpha is set ten times, never once for each unit, and copies each digit on
 * whole device pixels with no resampling. Its arrays are made once and reused.
 */
export class FieldBlitter {
  /** How many units of the last frame were bright enough to draw. */
  live = 0;
  private X = new Float32Array(0);
  private Y = new Float32Array(0);
  private binOf = new Uint8Array(0);
  private sorted = new Uint32Array(0);
  private readonly counts = new Uint32Array(ALPHA_BINS + 1);
  private readonly starts = new Uint32Array(ALPHA_BINS + 2);
  private readonly cursor = new Uint32Array(ALPHA_BINS + 1);

  /** Room for `n` units: made when a field is measured, so a frame makes nothing. */
  ensure(n: number): void {
    if (this.X.length >= n) return;
    this.X = new Float32Array(n);
    this.Y = new Float32Array(n);
    this.binOf = new Uint8Array(n);
    this.sorted = new Uint32Array(n);
  }

  /** Starts a frame. */
  begin(n: number): void {
    this.ensure(n);
    this.counts.fill(0);
    this.live = 0;
  }

  /** Unit `i` is at device pixel (`x`, `y`) at brightness level `bin` (0 draws nothing). */
  put(i: number, x: number, y: number, bin: number): void {
    this.X[i] = x;
    this.Y[i] = y;
    this.binOf[i] = bin;
    this.counts[bin] = (this.counts[bin] ?? 0) + 1;
    if (bin > 0) this.live++;
  }

  /** Draws the frame's units: digit `q[i]` of the atlas for each. */
  paint(
    ctx: CanvasRenderingContext2D,
    atlas: Atlas,
    q: Uint8Array,
    n: number,
    width: number,
    height: number,
  ): void {
    const { counts, starts, cursor, binOf, sorted, X, Y } = this;
    // A counting sort by brightness: the alpha is set once for each level, never once for each unit.
    starts[0] = 0;
    for (let b = 0; b <= ALPHA_BINS; b++) starts[b + 1] = (starts[b] ?? 0) + (counts[b] ?? 0);
    for (let b = 0; b <= ALPHA_BINS; b++) cursor[b] = starts[b] ?? 0;
    for (let i = 0; i < n; i++) {
      const b = binOf[i] ?? 0;
      sorted[cursor[b] ?? 0] = i;
      cursor[b] = (cursor[b] ?? 0) + 1;
    }
    // Copied on whole device pixels (no resampling), and not at all when the digit is off the canvas.
    const { image, cw, ch, offX, offY } = atlas;
    for (let b = 1; b <= ALPHA_BINS; b++) {
      const from = starts[b] ?? 0;
      const to = starts[b + 1] ?? 0;
      if (to === from) continue;
      ctx.globalAlpha = Math.min(1, b / ALPHA_BINS);
      for (let k = from; k < to; k++) {
        const i = sorted[k] ?? 0;
        const px = Math.round(X[i] ?? 0) + offX;
        const py = Math.round(Y[i] ?? 0) + offY;
        if (px + cw < 0 || py + ch < 0 || px > width || py > height) continue;
        ctx.drawImage(image, (q[i] ?? 0) * cw, 0, cw, ch, px, py, cw, ch);
      }
    }
    ctx.globalAlpha = 1;
  }
}

/** The brightness levels a field is drawn in (a unit's alpha rounded to a tenth). */
export const FIELD_LEVELS = ALPHA_BINS;
/** How far from a text block a point is dimmed to nothing, and how far it is nudged away, in pixels. */
const KEEP_FEATHER = 20;
const KEEP_PUSH = 36;
const KEEP_MARGIN = 10;
const MAX_KEEPS = 48;

export function startHero(parts: HeroParts): { destroy(): void } {
  const { track, stage, canvas } = parts;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { destroy() {} };
  const media = window.matchMedia(STATIC_QUERY);
  const bytes = heroBytes();
  const root = document.documentElement;

  let geo: Geometry | undefined;
  let ink: Rgb = { r: 22, g: 20, b: 15 };
  let atlas: Atlas | undefined;
  let shown = 0;
  let target = 0;
  let last = 0;
  let intro0 = 0;
  let visible = false;
  let raf = 0;
  let destroyed = false;
  let stillSettled = false;
  let cleared = false;
  let lastRp = "";
  let lastSet = "";
  const written = new WeakMap<HTMLElement, string>();
  /** How visible each text block is right now, which is how hard the field keeps away from it. */
  const vis = new Map<HTMLElement, number>();

  /** Writes a style only when it changed: the frame does no work for what stood still. */
  function put(el: HTMLElement, opacity: number, transform: string, hide = false): void {
    const o = opacity >= 0.999 ? "1" : opacity <= 0.001 ? "0" : opacity.toFixed(3);
    const v = hide ? (opacity <= 0.01 ? "hidden" : "visible") : "";
    const key = `${o}|${transform}|${v}`;
    vis.set(el, opacity);
    if (written.get(el) === key) return;
    written.set(el, key);
    el.style.opacity = o;
    el.style.transform = transform;
    el.style.visibility = v;
  }

  const lift = (y: number): string => (y === 0 ? "" : `translate3d(0, ${y.toFixed(1)}px, 0)`);

  function clearInline(): void {
    const all: HTMLElement[] = [
      ...parts.words,
      parts.sub,
      parts.sentence,
      parts.card,
      parts.skip,
      parts.refused,
      parts.reason,
      parts.carried,
      parts.caption,
      parts.endTrue,
      parts.endLie,
      ...parts.chapters,
      ...parts.strikes,
    ];
    for (const el of all) {
      el.style.opacity = "";
      el.style.transform = "";
      el.style.visibility = "";
      written.delete(el);
    }
    parts.card.style.removeProperty("--rp");
    parts.card.style.removeProperty("--set");
    parts.card.style.removeProperty("--fit");
    lastRp = "";
    lastSet = "";
    parts.card.style.pointerEvents = "";
    stage.removeAttribute("data-film");
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }

  function readColours(): void {
    ink = rgbOf(getComputedStyle(root).getPropertyValue("--ink"), ink);
  }

  /** Everything that depends on the size of the stage, the fonts and the card: measured here, never in a frame. */
  function measure(): void {
    if (destroyed || media.matches || !ctx) return;
    readColours();
    stage.setAttribute("data-film", "on");
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (w < 10 || h < 10) return;
    // The middle of the stage ends where the links begin, whatever they come to in this window.
    const room = Math.ceil(h - placeIn(parts.actions, stage).y + 14);
    if (stage.style.getPropertyValue("--actions-h") !== `${room}px`) {
      stage.style.setProperty("--actions-h", `${room}px`);
    }
    const phone = w < 640;
    // Where the sentence and the card sit one above the other, say whether both fit; if not, the sentence leaves.
    stage.removeAttribute("data-sentence");
    const mid = parts.sentence.parentElement;
    let leaves = false;
    if (mid && w <= 896) {
      // The card's side keeps room for the finished card, so this reads the same before and after the card has its answer.
      const side = parts.card.parentElement ?? parts.card;
      leaves = parts.sentence.offsetHeight + 16 + side.offsetHeight > mid.clientHeight;
      if (leaves) stage.setAttribute("data-sentence", "leaves");
    }
    // A card taller than the room it has (a short phone, a long reason the chain was not read) is drawn a little smaller, never over the links.
    const roomFor = mid ? mid.clientHeight - 4 : 0;
    const natural = parts.card.offsetHeight;
    const fit = roomFor > 0 && natural > roomFor ? Math.max(0.72, roomFor / natural) : 1;
    const fitText = fit.toFixed(3);
    if (parts.card.style.getPropertyValue("--fit") !== fitText) {
      parts.card.style.setProperty("--fit", fitText);
    }
    const dpr = Math.min(window.devicePixelRatio || 1, phone ? 1.5 : 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    // Resizing a canvas resets its state: the digits are copied pixel for pixel, never resampled.
    ctx.imageSmoothingEnabled = false;

    const rand = mulberry(0x5eed1234);
    // How many units: every hex digit on a laptop, fewer on a phone, spread evenly through the bytes.
    const full = bytes.length * 2;
    const n = Math.min(full, phone ? 1000 : 2444);
    const index = (i: number): number => (n === full ? i : Math.floor((i * full) / n));
    const nibble = (at: number): number => {
      const k = ((at % full) + full) % full;
      const byte = bytes[k >> 1] ?? 0;
      return k & 1 ? byte & 15 : byte >> 4;
    };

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
    const ox = new Float32Array(n);
    const oy = new Float32Array(n);
    const swirl = new Float32Array(n);
    const rank = new Float32Array(n);
    const q = new Uint8Array(n);
    const takes = new Uint8Array(n);

    // ---- Where each unit lives in the field, and how bright it is: a lattice read left to right and top to bottom in the order of the bytes.
    const wantW = Math.sqrt((w * h) / n);
    const cols = Math.max(1, Math.round(w / wantW));
    const rows = Math.ceil(n / cols);
    const cellW = w / cols;
    const cellH = Math.min(h / rows, cellW * 1.35);
    const top = (h - rows * cellH) / 2;
    const cxs = w / 2;
    const cys = h / 2;
    const rmax = Math.hypot(cxs, cys);
    for (let i = 0; i < n; i++) {
      const nib = nibble(index(i));
      hx[i] = ((i % cols) + 0.5) * cellW;
      hy[i] = top + (((i / cols) | 0) + 0.5) * cellH;
      q[i] = nib;
      base[i] = 0.17 + 0.36 * (nib / 15);
      rx[i] = rand() * 2 - 1;
      ry[i] = rand() * 2 - 1;
      arc[i] = (rand() * 2 - 1) * 0.5;
      d1[i] = rand();
      d2[i] = rand();
      di[i] = Math.min(1, (hy[i] ?? 0) / h + rand() * 0.25);
      ph[i] = rand() * Math.PI * 2;
      // What a frame would otherwise work out for every unit every time: its offset from the middle and how hard the swirl takes it.
      ox[i] = (hx[i] ?? 0) - cxs;
      oy[i] = (hy[i] ?? 0) - cys;
      swirl[i] = (1 - Math.hypot(ox[i] ?? 0, oy[i] ?? 0) / rmax) ** 1.4;
      rank[i] = (i * 0.6180339887498949) % 1;
    }
    atlas = buildAtlas(ink, Math.max(8, Math.min(13, Math.round(cellW * 0.46))), dpr) ?? atlas;

    // ---- The sentence: its lines as the page sets them, drawn on a scratch canvas to find the pixels of the letters.
    const scratch = document.createElement("canvas");
    scratch.width = w;
    scratch.height = h;
    const sc = scratch.getContext("2d", { willReadFrequently: true });
    const ink2: number[] = [];
    let inkCount = 0;
    let data: Uint8ClampedArray | undefined;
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
        const said = line.getAttribute("data-sample") ?? line.textContent ?? "";
        const text = cs.textTransform === "uppercase" ? said.toUpperCase() : said;
        const m = sc.measureText(text);
        const asc = m.fontBoundingBoxAscent ?? place.h * 0.8;
        const desc = m.fontBoundingBoxDescent ?? place.h * 0.2;
        sc.fillText(text, place.x, place.y + (place.h - (asc + desc)) / 2 + asc);
      }
      data = sc.getImageData(0, 0, w, h).data;
      for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 0) > 120) inkCount++;
    }
    // One place per unit, about one and a quarter times over, on a grid fine enough for the letters to read.
    const stride = Math.max(1, Math.round(Math.sqrt(inkCount / Math.max(1, n * 0.8))));
    if (data) {
      for (let y = 0; y < h; y += stride) {
        for (let x = 0; x < w; x += stride) {
          if ((data[(y * w + x) * 4 + 3] ?? 0) > 120) ink2.push(x, y);
        }
      }
    }
    const spotCount = ink2.length / 2;
    const order = new Uint32Array(spotCount);
    for (let i = 0; i < spotCount; i++) order[i] = i;
    for (let i = spotCount - 1; i > 0; i--) {
      const j = (rand() * (i + 1)) | 0;
      const t = order[i] ?? 0;
      order[i] = order[j] ?? 0;
      order[j] = t;
    }
    const taking = Math.min(n, spotCount);
    const jitter = stride > 1 ? stride * 0.45 : 0.9;
    for (let i = 0; i < n; i++) {
      const k = Math.floor((i * taking) / n);
      const wanted = Math.floor(((i + 1) * taking) / n) > k;
      if (wanted && k < taking) {
        const s = order[k] ?? 0;
        sx[i] = (ink2[s * 2] ?? 0) + (rand() - 0.5) * jitter;
        sy[i] = (ink2[s * 2 + 1] ?? 0) + (rand() - 0.5) * jitter;
        takes[i] = 1;
      } else {
        sx[i] = (hx[i] ?? 0) + (rx[i] ?? 0) * w * 0.5;
        sy[i] = (hy[i] ?? 0) + (ry[i] ?? 0) * h * 0.5;
      }
    }

    // ---- The card: its outline and the rules inside it (whatever the card marks with `data-rule`), where the units settle. The text is never under them.
    const card = placeIn(parts.card, stage);
    const rules: number[] = [];
    for (const el of parts.card.querySelectorAll<HTMLElement>("[data-rule]")) {
      const r = placeIn(el, stage);
      if (r.y > card.y + 4 && r.y < card.y + card.h - 4) rules.push(r.y);
    }
    const perimeter = 2 * (card.w + card.h);
    const total = perimeter + rules.length * card.w;
    for (let i = 0; i < n; i++) {
      let t = rand() * total;
      if (t < card.w) {
        cx[i] = card.x + t;
        cy[i] = card.y;
      } else if (t < card.w + card.h) {
        cx[i] = card.x + card.w;
        cy[i] = card.y + (t - card.w);
      } else if (t < 2 * card.w + card.h) {
        cx[i] = card.x + card.w - (t - card.w - card.h);
        cy[i] = card.y + card.h;
      } else if (t < perimeter) {
        cx[i] = card.x;
        cy[i] = card.y + card.h - (t - 2 * card.w - card.h);
      } else {
        t -= perimeter;
        const which = Math.min(rules.length - 1, Math.floor(t / card.w));
        cx[i] = card.x + (t - which * card.w);
        cy[i] = rules[which] ?? card.y;
      }
    }

    // ---- The text the field keeps clear of.
    const keeps: Keep[] = [];
    const keep = (
      el: HTMLElement | null,
      key: HTMLElement,
      soft: boolean,
      margin: number,
    ): void => {
      if (!el) return;
      const r = placeIn(el, stage);
      if (r.w < 2 || r.h < 2) return;
      keeps.push({
        x0: r.x - margin,
        y0: r.y - margin,
        x1: r.x + r.w + margin,
        y1: r.y + r.h + margin,
        soft,
        key,
      });
    };
    parts.words.forEach((el) => {
      const inner = el.querySelector<HTMLElement>(".w");
      keep(inner ?? el, el, true, 0);
    });
    keep(parts.sub, parts.sub, false, KEEP_MARGIN);
    for (const child of parts.actions.children) {
      if (child instanceof HTMLElement) keep(child, parts.actions, false, KEEP_MARGIN);
    }
    keep(parts.chapterBox, parts.chapterBox, false, KEEP_MARGIN);
    keep(parts.skip, parts.skip, false, KEEP_MARGIN);
    keep(parts.caption, parts.caption, false, KEEP_MARGIN);
    keep(parts.refused, parts.refused, false, KEEP_MARGIN + 6);
    keep(parts.reason, parts.reason, false, KEEP_MARGIN);
    keep(parts.carried, parts.carried, false, KEEP_MARGIN + 6);

    const trackTop = track.getBoundingClientRect().top + window.scrollY;
    const pinTop = Number.parseFloat(getComputedStyle(stage).top) || 0;
    // The arrays a frame writes into, made here so a frame makes none.
    blitter.ensure(n);
    geo = {
      w,
      h,
      dpr,
      phone,
      start: trackTop - pinTop,
      pinned: track.offsetHeight - h,
      cardRise: Math.min(28, h * 0.035),
      lift: Math.min(h * 0.14, 130),
      keeps,
      leaves,
      units: {
        n,
        hx,
        hy,
        sx,
        sy,
        cx,
        cy,
        rx,
        ry,
        arc,
        d1,
        d2,
        di,
        ph,
        base,
        ox,
        oy,
        swirl,
        rank,
        q,
        takes,
      },
    };
    stillSettled = false;
    cleared = false;
    if (!intro0) intro0 = performance.now();
  }

  /**
   * The share of the units a frame draws. It starts at what the device seems fit for (fewer cores,
   * a lighter start) and steps down while the frames of a scroll keep arriving late because of the
   * work this field does, to a floor that still reads as the same field, and back up slowly when
   * they have been easy for a while. A frame that is late for some other reason (the page being
   * busy, a screen refreshing at its own pace) does not thin the field: only our own cost counts.
   */
  const cores = navigator.hardwareConcurrency || 4;
  const qualityStart = cores <= 2 ? 0.55 : cores <= 4 ? 0.8 : 1;
  let quality = qualityStart;
  let qualityShown = quality;
  let slow = 0;
  let calm = 0;
  function watch(dt: number, work: number): void {
    if (work > 10 || (dt > 24 && work > 6)) {
      slow += 1;
      calm = 0;
    } else {
      slow = Math.max(0, slow - 0.25);
      if (work < 4) calm += 1;
    }
    if (slow >= 6 && quality > 0.3) {
      quality = Math.max(0.3, quality * 0.78);
      slow = 0;
    } else if (calm >= 120 && quality < qualityStart) {
      quality = Math.min(qualityStart, quality * 1.12);
      calm = 0;
    }
  }

  const blitter = new FieldBlitter();
  const kx0 = new Float32Array(MAX_KEEPS);
  const ky0 = new Float32Array(MAX_KEEPS);
  const kx1 = new Float32Array(MAX_KEEPS);
  const ky1 = new Float32Array(MAX_KEEPS);
  const kw = new Float32Array(MAX_KEEPS);
  const ks = new Uint8Array(MAX_KEEPS);

  function draw(now: number): void {
    if (!geo || !ctx) return;
    const { units: u, w, h, dpr } = geo;
    const n = u.n;
    const p = shown;
    if (!fieldVisible(p) || fieldLevel(p) < 0.01) {
      if (!cleared) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        cleared = true;
      }
      return;
    }
    cleared = false;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const level = fieldLevel(p);
    const intro = clamp01((now - intro0) / 1300);
    const wobble = p * 14;
    const wobble2 = wobble * 0.85;
    const cxs = w / 2;
    const cys = h / 2;
    const spread = Math.min(w, h) * 0.2;
    const cam = camera(p);
    const scatter = ease(segment(p, PHASES.scatter[0], PHASES.scatter[1]));
    const gatherLen = PHASES.gather[1] - PHASES.gather[0] - GATHER_SPREAD;
    const cardLen = PHASES.toCard[1] - PHASES.toCard[0] - CARD_SPREAD;
    qualityShown += (quality - qualityShown) * 0.08;
    if (Math.abs(quality - qualityShown) < 0.002) qualityShown = quality;
    const keepShare = qualityShown;

    // The text blocks to keep clear of right now, with how strongly (their own visibility).
    let K = 0;
    for (const k of geo.keeps) {
      const weight = k.key === parts.actions ? 1 : (vis.get(k.key) ?? 1);
      if (weight < 0.03 || K >= MAX_KEEPS) continue;
      kx0[K] = k.x0;
      ky0[K] = k.y0;
      kx1[K] = k.x1;
      ky1[K] = k.y1;
      kw[K] = weight;
      ks[K] = k.soft ? 1 : 0;
      K++;
    }

    blitter.begin(n);
    for (let i = 0; i < n; i++) {
      const soft = clamp01((keepShare - (u.rank[i] ?? 0)) * 10);
      if (soft <= 0) {
        blitter.put(i, 0, 0, 0);
        continue;
      }
      const g0 = PHASES.gather[0] + GATHER_SPREAD * (u.d1[i] ?? 0);
      const gather = p <= g0 ? 0 : ease(segment(p, g0, g0 + gatherLen));
      const c0 = PHASES.toCard[0] + CARD_SPREAD * (u.d2[i] ?? 0);
      const toCard = p <= c0 ? 0 : ease(segment(p, c0, c0 + cardLen));
      const dx = u.ox[i] ?? 0;
      const dy = u.oy[i] ?? 0;
      const drift = scatter * (1 - gather);
      let x: number;
      let y: number;
      if (scatter === 0) {
        x = u.hx[i] ?? 0;
        y = u.hy[i] ?? 0;
      } else {
        // Breaks apart: a slow swirl about the middle, larger at the centre, and a scatter of its own.
        const ang = scatter * 0.9 * (u.swirl[i] ?? 0);
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const phase = u.ph[i] ?? 0;
        const flow = drift * spread;
        x = cxs + dx * ca - dy * sa + (u.rx[i] ?? 0) * flow + Math.sin(wobble + phase) * 10 * drift;
        y =
          cys +
          dx * sa +
          dy * ca +
          (u.ry[i] ?? 0) * flow +
          Math.cos(wobble2 + phase * 1.3) * 8 * drift;
      }
      if (cam !== 1) {
        x = cxs + (x - cxs) * cam;
        y = cys + (y - cys) * cam;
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
      // Leaves the letters for the outline of the card.
      if (toCard > 0) {
        const arc = Math.sin(Math.PI * toCard) * (u.arc[i] ?? 0);
        const tx = u.cx[i] ?? 0;
        const ty = u.cy[i] ?? 0;
        const nx = -(ty - y);
        const ny = tx - x;
        x = lerp(x, tx, toCard) + nx * arc * 0.3;
        y = lerp(y, ty, toCard) + ny * arc * 0.3;
      }
      let a = (u.base[i] ?? 0.3) * level * soft;
      if (intro < 1) a *= clamp01(intro * 1.7 - (u.di[i] ?? 0) * 0.7);
      // A unit with no letter to go to fades while the others gather.
      if (!u.takes[i]) a *= 1 - gather;
      else a *= lerp(1, 1.35, gather);

      // Keeps clear of the text: parts around each block and thins out as it comes near.
      for (let k = 0; k < K; k++) {
        const bx0 = kx0[k] ?? 0;
        const by0 = ky0[k] ?? 0;
        const bx1 = kx1[k] ?? 0;
        const by1 = ky1[k] ?? 0;
        if (
          x < bx0 - KEEP_PUSH ||
          x > bx1 + KEEP_PUSH ||
          y < by0 - KEEP_PUSH ||
          y > by1 + KEEP_PUSH
        )
          continue;
        const weight = kw[k] ?? 1;
        const ex = Math.max(bx0 - x, 0, x - bx1);
        const ey = Math.max(by0 - y, 0, y - by1);
        if (ex === 0 && ey === 0) {
          a *= ks[k] ? lerp(1, 0.13, weight) : 1 - weight;
          continue;
        }
        if (ks[k]) continue;
        const dist = Math.sqrt(ex * ex + ey * ey);
        const nearness = 1 - dist / KEEP_PUSH;
        const push = nearness * nearness * 16 * weight;
        x += (x < bx0 ? -1 : x > bx1 ? 1 : 0) * push * (ex / dist);
        y += (y < by0 ? -1 : y > by1 ? 1 : 0) * push * (ey / dist);
        a *= lerp(1, clamp01(dist / KEEP_FEATHER), weight);
      }

      blitter.put(i, x * dpr, y * dpr, Math.min(ALPHA_BINS, Math.round(a * ALPHA_BINS)));
    }
    if (blitter.live === 0 || !atlas) return;
    blitter.paint(ctx, atlas, u.q, n, canvas.width, canvas.height);
  }

  function applyDom(p: number): void {
    if (!geo) return;
    const n = parts.words.length;
    parts.words.forEach((el, i) => {
      const s = wordState(p, i, n, geo?.lift ?? 80);
      put(el, s.opacity, lift(s.y));
    });
    const sub = subState(p, (geo.lift ?? 80) * 0.7);
    put(parts.sub, sub.opacity, lift(sub.y));
    CHAPTERS.forEach((_, i) => {
      const el = parts.chapters[i];
      if (el) put(el, chapterOpacity(p, i), "");
    });
    put(parts.skip, skipOpacity(p), "", true);
    const sentence = sentenceState(p, geo.leaves);
    put(
      parts.sentence,
      sentence.opacity,
      sentence.scale === 1 ? "" : `scale(${sentence.scale.toFixed(4)})`,
      true,
    );
    // The strike is drawn line by line, each a little after the one above.
    const strike = strikeAmount(p);
    parts.strikes.forEach((el, i) => {
      const s = ease(clamp01((strike - i * 0.2) / 0.6));
      put(el, 1, s <= 0.001 ? "scaleX(0)" : `scaleX(${s.toFixed(3)})`);
    });
    const lie = lookalikeShown(p);
    put(parts.endLie, lie, "");
    put(parts.endTrue, 1 - lie, "");
    const refused = refusedStamp(p);
    put(
      parts.refused,
      refused.opacity,
      `translate3d(0, ${refused.y.toFixed(1)}px, 0) scale(${refused.scale.toFixed(3)}) rotate(-6deg)`,
      true,
    );
    put(parts.reason, reasonOpacity(p), "", true);
    const carried = carriedStamp(p);
    put(
      parts.carried,
      carried.opacity,
      `translate3d(0, ${carried.y.toFixed(1)}px, 0) scale(${carried.scale.toFixed(3)}) rotate(3deg)`,
      true,
    );
    put(parts.caption, captionOpacity(p), "", true);
    const c = cardState(p, geo.cardRise);
    put(parts.card, c.opacity, lift(c.y), true);
    // The card reads two numbers from its own element: how far its record is written (`--rp`) and how far it still lies tilted (`--set`).
    const rows = c.rows.toFixed(3);
    if (rows !== lastRp) {
      lastRp = rows;
      parts.card.style.setProperty("--rp", rows);
    }
    const settle = c.settle.toFixed(3);
    if (settle !== lastSet) {
      lastSet = settle;
      parts.card.style.setProperty("--set", settle);
    }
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
  ro.observe(parts.card);
  const onFonts = (): void => later();
  document.fonts?.addEventListener("loadingdone", onFonts);
  void document.fonts?.ready.then(later);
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

  /** The end of the film: where the scroll stands when the card has arrived. */
  const endScroll = (): number => (geo ? geo.start + Math.max(1, geo.pinned - 0.3 * geo.h) : 0);
  // A keyboard user who reaches the card before the film has shown it is taken to the end of the film.
  const onFocus = (e: FocusEvent): void => {
    if (!geo || media.matches) return;
    if (parts.card.contains(e.target as Node) && shown < 0.9) {
      window.scrollTo({ top: endScroll(), behavior: "auto" });
      shown = 1;
      stillSettled = false;
      wake();
    }
  };
  parts.card.addEventListener("focusin", onFocus);
  // "Skip the film": to the end state at once, with no glide through the scenes in between.
  const onSkip = (): void => {
    if (!geo || media.matches) return;
    window.scrollTo({ top: endScroll(), behavior: "auto" });
    shown = 1;
    stillSettled = false;
    wake();
    parts.actions.querySelector<HTMLElement>("a, button")?.focus({ preventScroll: true });
  };
  parts.skip.addEventListener("click", onSkip);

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
      media.removeEventListener("change", onMedia);
      parts.card.removeEventListener("focusin", onFocus);
      parts.skip.removeEventListener("click", onSkip);
      clearInline();
    },
  };
}
