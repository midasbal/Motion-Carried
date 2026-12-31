import { DESIGN_EVENT } from "../options.js";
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
 * layout in a frame: the geometry is measured when the window, the fonts or the choices change,
 * never while it plays.
 *
 * The field is made from the reference payout's real signed bytes, one unit for every bit (points)
 * or every hex digit (the other treatments). Each unit has a home in the field, a place in the
 * letters of the sentence those bytes say, and a place on the frame of the card, and its position is
 * a function of the timeline alone. Whatever text a person has to read is kept clear of the field:
 * units part around it and fade as they come near (see `keeps`).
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

type Field = "points" | "characters" | "halftone" | "ledger" | "particles";
const FIELDS: readonly Field[] = ["points", "characters", "halftone", "ledger", "particles"];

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
  /** Home in the field, place in the sentence, place on the card's frame, flow vector, arc, delays, brightness. */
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
  /** Depth: how strongly the unit follows the camera and the flow (1 except for particles). */
  readonly dz: Float32Array;
  /** The value of the digit (0 to 15), or the depth (0 to 2) of a particle. */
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
  /** The size of a unit (in pixels, across) once it lies on a letter or on the card's frame. */
  readonly letterPx: number;
  /** A halftone dot's radius for each hex digit. */
  readonly dotRadii: Float32Array;
}

const ALPHA_BINS = 10;
/** The halftone's smallest dot, as a radius in pixels. */
const DOT_MIN = 0.45;
/** The particles' sizes at the three depths, in pixels across. */
const PARTICLE_PX = [1.5, 2.2, 3.1] as const;
/** How far from a text block a point is dimmed to nothing, and how far it is nudged away, in pixels. */
const KEEP_FEATHER = 20;
const KEEP_PUSH = 36;
const KEEP_MARGIN = 10;

export function startHero(parts: HeroParts): { destroy(): void } {
  const { track, stage, canvas } = parts;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { destroy() {} };
  const media = window.matchMedia(STATIC_QUERY);
  const bytes = heroBytes();
  const root = document.documentElement;

  let geo: Geometry | undefined;
  let ink: Rgb = { r: 22, g: 20, b: 15 };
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
  let cleared = false;
  const written = new WeakMap<HTMLElement, string>();
  /** How visible each text block is right now, which is how hard the field keeps away from it. */
  const vis = new Map<HTMLElement, number>();

  const fieldKind = (): Field => {
    const v = root.getAttribute("data-d-field");
    return (FIELDS as readonly string[]).includes(v ?? "") ? (v as Field) : "points";
  };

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
    parts.card.style.pointerEvents = "";
    stage.removeAttribute("data-film");
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }

  function readColours(): void {
    ink = rgbOf(getComputedStyle(root).getPropertyValue("--ink"), ink);
  }

  /** The glyphs of the hex digits, drawn once in the ink colour, so a frame copies them instead of setting type. */
  function buildGlyphs(fontPx: number, dpr: number): void {
    const family = getComputedStyle(root).getPropertyValue("--font-mono").trim() || "monospace";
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
    const field = fieldKind();
    if (field !== settledField) {
      // Letters cost the most to draw: that field starts a little lighter, and the share still adapts from there.
      settledField = field;
      quality = field === "characters" ? 0.6 : 1;
      qualityShown = quality;
      slow = 0;
    }
    const dpr = Math.min(
      window.devicePixelRatio || 1,
      field === "characters" ? (phone ? 1.5 : 2) : phone ? 1.25 : 1.5,
    );
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const rand = mulberry(0x5eed1234);
    // How many units: every bit (points) or every hex digit on a laptop, fewer on a phone, spread evenly through the bytes.
    const full = field === "points" ? bytes.length * 8 : bytes.length * 2;
    const most = field === "points" ? (phone ? 3200 : 9936) : phone ? 1000 : 2444;
    const n = Math.min(full, most);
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
    const dz = new Float32Array(n).fill(1);
    const q = new Uint8Array(n);
    const takes = new Uint8Array(n);

    // ---- Where each unit lives in the field, and how bright it is: all from its own byte.
    let pitchX = 0;
    let rMax = 0;
    if (field === "particles") {
      // Position is data: two digits give how far across, two more how far down.
      const depthDz = [0.55, 1, 1.7];
      const depthBase = [0.5, 0.72, 0.95];
      for (let i = 0; i < n; i++) {
        const at = index(i);
        const a = nibble(at);
        const b = nibble(at + 1);
        const c = nibble(at + 2);
        const d = nibble(at + 3);
        const depth = (a + b + c + d + i) % 3;
        hx[i] = ((a * 16 + b) / 255) * w * 0.98 + w * 0.01 + (rand() - 0.5) * 6;
        hy[i] = ((c * 16 + d) / 255) * h * 0.98 + h * 0.01 + (rand() - 0.5) * 6;
        q[i] = depth;
        dz[i] = depthDz[depth] ?? 1;
        base[i] = (depthBase[depth] ?? 0.5) * (0.8 + 0.2 * (a / 15));
      }
    } else if (field === "halftone") {
      // A screen turned 45 degrees, as a printer sets it (neighbours a pitch apart, on rows half a pitch
      // times the root of two apart); one dot for each hex digit, the dot's area its value.
      let pitch = Math.sqrt((w * h) / n);
      let list: number[] = [];
      for (let attempt = 0; attempt < 14; attempt++) {
        list = [];
        const rowGap = pitch / Math.SQRT2;
        const colGap = pitch * Math.SQRT2;
        for (let j = 0; j * rowGap <= h + rowGap; j++) {
          const shift = j % 2 ? rowGap : 0;
          for (let x = shift; x <= w + colGap; x += colGap) {
            if (x <= w) list.push(x, j * rowGap);
          }
        }
        if (list.length / 2 >= n) break;
        pitch *= 0.96;
      }
      const have = list.length / 2;
      // Reading order, top to bottom, so the bytes run down the page.
      const idx = Array.from({ length: have }, (_, k) => k).sort(
        (a, b) =>
          (list[a * 2 + 1] ?? 0) - (list[b * 2 + 1] ?? 0) ||
          (list[a * 2] ?? 0) - (list[b * 2] ?? 0),
      );
      for (let i = 0; i < n; i++) {
        const pick = idx[Math.floor((i * have) / n)] ?? 0;
        hx[i] = list[pick * 2] ?? 0;
        hy[i] = list[pick * 2 + 1] ?? 0;
        q[i] = nibble(index(i));
        base[i] = 0.62;
      }
      rMax = Math.min(5.4, pitch * 0.3);
      pitchX = pitch;
    } else {
      // A lattice read left to right and top to bottom in the order of the bytes.
      const ledger = field === "ledger";
      const wantW = ledger ? (phone ? 36 : 58) : Math.sqrt((w * h) / n);
      const cols = Math.max(1, Math.round(w / wantW));
      const rows = Math.ceil(n / cols);
      const cellW = w / cols;
      const cellH = ledger ? Math.min(h / rows, 9) : Math.min(h / rows, cellW * 1.35);
      const top = (h - rows * cellH) / 2;
      pitchX = cellW;
      for (let i = 0; i < n; i++) {
        const at = index(i);
        const col = i % cols;
        const row = (i / cols) | 0;
        hx[i] = ledger ? col * cellW + cellW * 0.08 : (col + 0.5) * cellW;
        hy[i] = top + (row + 0.5) * cellH;
        if (field === "points") {
          const bit = ((bytes[at >> 3] ?? 0) >> (7 - (at & 7))) & 1;
          base[i] = bit ? 0.58 : 0.2;
        } else {
          const nib = nibble(at);
          q[i] = nib;
          base[i] = field === "ledger" ? 0.42 + 0.4 * (nib / 15) : 0.17 + 0.36 * (nib / 15);
        }
      }
    }
    for (let i = 0; i < n; i++) {
      rx[i] = rand() * 2 - 1;
      ry[i] = rand() * 2 - 1;
      arc[i] = (rand() * 2 - 1) * 0.5;
      d1[i] = rand();
      d2[i] = rand();
      di[i] = Math.min(1, (hy[i] ?? 0) / h + rand() * 0.25);
      ph[i] = rand() * Math.PI * 2;
    }
    if (field === "characters") {
      buildGlyphs(Math.max(8, Math.min(13, Math.round(pitchX * 0.46))), dpr);
    }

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
    // How far apart the units come to lie on the letters, which says how big each must be to fill them in.
    const spacing = Math.sqrt(inkCount / Math.max(1, taking));
    const letterPx = Math.max(1.6, Math.min(6, spacing * (field === "halftone" ? 1.3 : 1.12)));
    const dotRadii = new Float32Array(16);
    for (let k = 0; k < 16; k++) {
      // The area of a printed dot grows with the digit.
      dotRadii[k] = DOT_MIN + (rMax - DOT_MIN) * Math.sqrt(k / 15);
    }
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

    // ---- The card: its frame and the rules between its rows, where the points settle. The text is never under them.
    const card = placeIn(parts.card, stage);
    const rules: number[] = [];
    for (const row of parts.card.querySelectorAll<HTMLElement>(".record-row")) {
      const r = placeIn(row, stage);
      if (r.y > card.y + 4) rules.push(r.y);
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
      letterPx,
      dotRadii,
      units: { n, field, hx, hy, sx, sy, cx, cy, rx, ry, arc, d1, d2, di, ph, base, dz, q, takes },
    };
    stillSettled = false;
    cleared = false;
    if (!intro0) intro0 = performance.now();
  }

  /**
   * The share of the units a frame draws, 1 at first. When the frames of a scroll keep coming later
   * than they should, the share steps down (to a floor that still reads as the same field) and stays
   * there, so a slow device sees a lighter field and a smooth film instead of a stutter.
   */
  let quality = 1;
  let qualityShown = 1;
  let slow = 0;
  let settledField = "";
  function watch(dt: number, work: number): void {
    if (dt > 24 || work > 11) slow += 1;
    else slow = Math.max(0, slow - 0.25);
    if (slow >= 6 && quality > 0.3) {
      quality = Math.max(0.3, quality * 0.78);
      slow = 0;
    }
  }

  let X = new Float32Array(0);
  let Y = new Float32Array(0);
  let M = new Float32Array(0);
  let order = new Uint32Array(0);
  let binOf = new Uint8Array(0);
  const kx0 = new Float32Array(48);
  const ky0 = new Float32Array(48);
  const kx1 = new Float32Array(48);
  const ky1 = new Float32Array(48);
  const kw = new Float32Array(48);
  const ks = new Uint8Array(48);

  function draw(now: number): void {
    if (!geo || !ctx) return;
    const { units: u, w, h, dpr } = geo;
    const n = u.n;
    if (X.length < n) {
      X = new Float32Array(n);
      Y = new Float32Array(n);
      M = new Float32Array(n);
      order = new Uint32Array(n);
      binOf = new Uint8Array(n);
    }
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
    const cxs = w / 2;
    const cys = h / 2;
    const rmax = Math.hypot(cxs, cys);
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
      if (weight < 0.03 || K >= 48) continue;
      kx0[K] = k.x0;
      ky0[K] = k.y0;
      kx1[K] = k.x1;
      ky1[K] = k.y1;
      kw[K] = weight;
      ks[K] = k.soft ? 1 : 0;
      K++;
    }

    const counts = new Uint32Array(ALPHA_BINS + 1);
    let live = 0;
    for (let i = 0; i < n; i++) {
      const rank = (i * 0.6180339887498949) % 1;
      const soft = clamp01((keepShare - rank) * 10);
      if (soft <= 0) {
        binOf[i] = 0;
        counts[0] = (counts[0] ?? 0) + 1;
        continue;
      }
      const d1 = u.d1[i] ?? 0;
      const d2 = u.d2[i] ?? 0;
      const dz = u.dz[i] ?? 1;
      const g0 = PHASES.gather[0] + GATHER_SPREAD * d1;
      const gather = p <= g0 ? 0 : ease(segment(p, g0, g0 + gatherLen));
      const c0 = PHASES.toCard[0] + CARD_SPREAD * d2;
      const toCard = p <= c0 ? 0 : ease(segment(p, c0, c0 + cardLen));
      const homeX = u.hx[i] ?? 0;
      const homeY = u.hy[i] ?? 0;
      const dx = homeX - cxs;
      const dy = homeY - cys;
      const drift = scatter * (1 - gather);
      let x: number;
      let y: number;
      if (scatter === 0) {
        x = homeX;
        y = homeY;
      } else {
        // Breaks apart: a slow swirl about the middle, larger at the centre, and a scatter of its own.
        const r = Math.hypot(dx, dy) / rmax;
        const ang = scatter * 0.9 * (1 - r) ** 1.4;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const phase = u.ph[i] ?? 0;
        const flow = drift * spread * dz;
        x =
          cxs +
          dx * ca -
          dy * sa +
          (u.rx[i] ?? 0) * flow +
          Math.sin(wobble + phase) * 10 * drift * dz;
        y =
          cys +
          dx * sa +
          dy * ca +
          (u.ry[i] ?? 0) * flow +
          Math.cos(wobble * 0.85 + phase * 1.3) * 8 * drift * dz;
      }
      if (cam !== 1) {
        const c = 1 + (cam - 1) * dz;
        x = cxs + (x - cxs) * c;
        y = cys + (y - cys) * c;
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
      // Leaves the letters for the frame of the card.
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
        const reach = KEEP_PUSH;
        if (x < bx0 - reach || x > bx1 + reach || y < by0 - reach || y > by1 + reach) continue;
        const weight = kw[k] ?? 1;
        const ox = Math.max(bx0 - x, 0, x - bx1);
        const oy = Math.max(by0 - y, 0, y - by1);
        if (ox === 0 && oy === 0) {
          a *= ks[k] ? lerp(1, 0.13, weight) : 1 - weight;
          continue;
        }
        const dist = Math.hypot(ox, oy);
        if (ks[k]) continue;
        const nearness = 1 - dist / reach;
        const push = nearness * nearness * 16 * weight;
        x += (x < bx0 ? -1 : x > bx1 ? 1 : 0) * push * (ox / dist);
        y += (y < by0 ? -1 : y > by1 ? 1 : 0) * push * (oy / dist);
        a *= lerp(1, clamp01(dist / KEEP_FEATHER), weight);
      }

      const b = Math.min(ALPHA_BINS, Math.round(a * ALPHA_BINS));
      X[i] = x * dpr;
      Y[i] = y * dpr;
      M[i] = Math.max(gather, toCard);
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
    const field = u.field;
    const size = Math.max(2, Math.round(1.5 * dpr));
    const half = size >> 1;
    const cellHalf = atlasCell >> 1;
    const ledgerLen = Math.max(4, Math.round((geo.phone ? 36 : 58) * 0.78 * dpr));
    const dash = Math.max(3, Math.round(4 * dpr));
    const hair = Math.max(1, Math.round(dpr));
    const [r, g, bl] = [ink.r, ink.g, ink.b];
    for (let b = 1; b <= ALPHA_BINS; b++) {
      const from = starts[b] ?? 0;
      const to = starts[b + 1] ?? 0;
      if (to === from) continue;
      const alpha = Math.min(1, b / ALPHA_BINS);
      if (field === "halftone") {
        // One path of circles for each brightness, filled once: the dot's size is its digit's, and grows or
        // shrinks to the size the letters need as it gathers.
        ctx.fillStyle = `rgba(${r}, ${g}, ${bl}, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        for (let k = from; k < to; k++) {
          const i = order[k] ?? 0;
          const rad = lerp(geo.dotRadii[u.q[i] ?? 0] ?? DOT_MIN, geo.letterPx / 2, M[i] ?? 0) * dpr;
          const px = Math.round(X[i] ?? 0);
          const py = Math.round(Y[i] ?? 0);
          ctx.moveTo(px + rad, py);
          ctx.arc(px, py, rad, 0, Math.PI * 2);
        }
        ctx.fill();
        continue;
      }
      if (field === "characters") {
        if (!atlas) continue;
        ctx.globalAlpha = alpha;
        for (let k = from; k < to; k++) {
          const i = order[k] ?? 0;
          ctx.drawImage(
            atlas,
            (u.q[i] ?? 0) * atlasCell,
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
        continue;
      }
      ctx.fillStyle = `rgba(${r}, ${g}, ${bl}, ${alpha.toFixed(3)})`;
      for (let k = from; k < to; k++) {
        const i = order[k] ?? 0;
        const px = Math.round(X[i] ?? 0);
        const py = Math.round(Y[i] ?? 0);
        if (field === "ledger") {
          const m = M[i] ?? 0;
          const len = Math.round(lerp(2 * dpr + ((u.q[i] ?? 0) / 15) * ledgerLen, dash, m));
          const thick = m > 0.5 ? Math.max(hair * 2, Math.round(geo.letterPx * dpr * 0.7)) : hair;
          ctx.fillRect(px, py, len, thick);
        } else if (field === "particles") {
          // Three depths, three sizes; once on a letter, one size, the size the letters need.
          const s = (PARTICLE_PX[u.q[i] ?? 0] ?? 2) * dpr;
          const mixed = Math.max(2, Math.round(lerp(s, geo.letterPx * dpr, M[i] ?? 0)));
          ctx.fillRect(px - (mixed >> 1), py - (mixed >> 1), mixed, mixed);
        } else {
          ctx.fillRect(px - half, py - half, size, size);
        }
      }
    }
  }

  function applyDom(p: number): void {
    if (!geo) return;
    const n = parts.words.length;
    let headline = 0;
    parts.words.forEach((el, i) => {
      const s = wordState(p, i, n, geo?.lift ?? 80);
      headline = Math.max(headline, s.opacity);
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
    const rows = c.rows.toFixed(3);
    if (parts.card.style.getPropertyValue("--rp") !== rows)
      parts.card.style.setProperty("--rp", rows);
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
  const onDesign = (): void => {
    // A new palette or field: let its fonts arrive, then measure and draw again.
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
      window.removeEventListener(DESIGN_EVENT, onDesign);
      media.removeEventListener("change", onMedia);
      parts.card.removeEventListener("focusin", onFocus);
      parts.skip.removeEventListener("click", onSkip);
      clearInline();
    },
  };
}
