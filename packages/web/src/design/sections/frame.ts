/**
 * The one frame loop of the first page's sections. Everything that moves below the film registers
 * here and nothing else owns a requestAnimationFrame: a piece that animates by itself (a canvas, a
 * drifting ring) gets a tick only while it is on screen, and a piece that follows the scroll (a
 * pinned section, a slide-in) is called with its own box only when the page has scrolled or been
 * resized. The loop sleeps when nothing is on screen and nothing has changed.
 *
 * Writes go through `setVar`, which touches the document only when a value changed, so a frame in
 * which nothing moved costs a few comparisons. With reduced motion nothing is registered at all:
 * each section's own styles show it complete and still.
 */

export const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

/** Whether the visitor asked for no motion, read when asked (it can change while the page is open). */
export const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia(REDUCED_QUERY).matches;

export const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** Slow in, slow out: the shape every entrance of the page shares. */
export const ease = (x: number): number => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/** The part of [a, b] that x has covered, 0 before it and 1 after it. */
export const segment = (x: number, a: number, b: number): number => clamp01((x - a) / (b - a));

type Tick = (now: number, dt: number) => void;
type Follow = (box: DOMRect, viewportHeight: number) => void;

interface Animator {
  readonly kind: "tick";
  readonly el: Element;
  readonly run: Tick;
}
interface Follower {
  readonly kind: "follow";
  readonly el: Element;
  readonly run: Follow;
}

const items = new Set<Animator | Follower>();
const visible = new Set<Element>();
let observer: IntersectionObserver | undefined;
let raf = 0;
let last = 0;
let dirty = true;
let listening = false;

function wake(): void {
  if (raf === 0) raf = requestAnimationFrame(frame);
}

function markDirty(): void {
  dirty = true;
  wake();
}

function frame(now: number): void {
  raf = 0;
  const dt = last === 0 ? 16 : Math.min(64, now - last);
  last = now;
  let animating = false;
  // Every box is read before anything is written, so the page lays out once.
  const boxes: [Follower, DOMRect][] = [];
  if (dirty) {
    dirty = false;
    for (const item of items) {
      if (item.kind === "follow" && visible.has(item.el)) {
        boxes.push([item, item.el.getBoundingClientRect()]);
      }
    }
  }
  const vh = window.innerHeight;
  for (const [item, box] of boxes) item.run(box, vh);
  for (const item of items) {
    if (item.kind === "tick" && visible.has(item.el)) {
      animating = true;
      item.run(now, dt);
    }
  }
  if (animating) raf = requestAnimationFrame(frame);
  else last = 0;
}

function ensureObserver(): IntersectionObserver {
  if (observer) return observer;
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) visible.add(e.target);
        else visible.delete(e.target);
      }
      markDirty();
    },
    { rootMargin: "30% 0px 30% 0px", threshold: 0 },
  );
  return observer;
}

function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener("scroll", markDirty, { passive: true });
  window.addEventListener("resize", markDirty, { passive: true });
}

function add(item: Animator | Follower): () => void {
  listen();
  items.add(item);
  ensureObserver().observe(item.el);
  markDirty();
  return () => {
    items.delete(item);
    // An element may be registered twice (a tick and a follow): it stays observed while any item holds it.
    let held = false;
    for (const other of items) if (other.el === item.el) held = true;
    if (!held) {
      observer?.unobserve(item.el);
      visible.delete(item.el);
    }
  };
}

/** A piece that moves by itself: `run` is called every frame while `el` is on screen. */
export function animate(el: Element, run: Tick): () => void {
  if (prefersReducedMotion()) return () => undefined;
  return add({ kind: "tick", el, run });
}

/**
 * A piece that is a function of where it sits in the window: `run` gets the element's box and the
 * window's height, once after each scroll or resize while the element is near the screen. Being a
 * pure function of position, it runs backwards exactly when the page is scrolled back.
 */
export function follow(el: Element, run: Follow): () => void {
  if (prefersReducedMotion()) return () => undefined;
  return add({ kind: "follow", el, run });
}

const written = new WeakMap<Element, Map<string, string>>();

/** Sets a custom property only when its value changed. */
export function setVar(el: HTMLElement | SVGElement, name: string, value: number | string): void {
  const text = typeof value === "number" ? value.toFixed(4) : value;
  let m = written.get(el);
  if (!m) {
    m = new Map();
    written.set(el, m);
  }
  if (m.get(name) === text) return;
  m.set(name, text);
  el.style.setProperty(name, text);
}

/** Sets an attribute only when its value changed. */
export function setAttr(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/**
 * How far a block has come into the window: 0 while its top is at `from` of the window's height
 * (or lower), 1 when its top has reached `to`. Both are fractions of the window's height.
 */
export const enter = (top: number, vh: number, from = 0.92, to = 0.5): number =>
  clamp01((top / vh - from) / (to - from));
