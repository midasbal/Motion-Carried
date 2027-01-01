import { REDUCED_QUERY } from "./sections/frame.js";

/**
 * The engine of the button's physics (press.css holds the look). One set of listeners on the document
 * serves every element marked `data-press`: the face lifts on a hover or a keyboard focus, leans up to
 * `LEAN` degrees toward the pointer, and comes down onto its plate on a press. The three numbers the
 * stylesheet reads (`--pt`, `--prx`, `--pry`) are eased here and written on the element only while it
 * is moving: when every button has settled the frame loop stops, so an idle page does no work.
 *
 * Touch: no lean and no lift, only the press. Reduced motion: the same three states, with no lean,
 * and each state is reached at once. Keyboard: a focus that shows a ring lifts the face, and Enter
 * (and Space on a real button) is the press.
 */

/** The most the face leans, in degrees. */
const LEAN = 3.6;
/** How far the face lifts off the plate on a hover, in pixels, and the plate's own offset it comes down by. */
const LIFT = 2.6;
const PLATE = 4;
/** Ease times, in milliseconds: the lift, the press (crisp) and the lean. */
const TAU = { lift: 75, press: 26, lean: 95 } as const;

interface Motion {
  hover: boolean;
  focus: boolean;
  pressed: boolean;
  fine: boolean;
  /** The lean the pointer asks for, each -1 to 1. */
  tx: number;
  ty: number;
  /** The eased state. */
  h: number;
  p: number;
  rx: number;
  ry: number;
  written: string;
}

const motions = new WeakMap<HTMLElement, Motion>();
const moving = new Set<HTMLElement>();
let frame = 0;
let last = 0;

const reduced = (): boolean => window.matchMedia(REDUCED_QUERY).matches;

/** The element that owns a target: the marked element it is inside, or the marked label of a form control. */
function owner(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const own = target.closest<HTMLElement>("[data-press]");
  if (own) return own;
  if (target instanceof HTMLInputElement) {
    for (const label of target.labels ?? []) if (label.hasAttribute("data-press")) return label;
  }
  return null;
}

function motion(el: HTMLElement): Motion {
  let m = motions.get(el);
  if (!m) {
    m = {
      hover: false,
      focus: false,
      pressed: false,
      fine: false,
      tx: 0,
      ty: 0,
      h: 0,
      p: 0,
      rx: 0,
      ry: 0,
      written: "",
    };
    motions.set(el, m);
  }
  return m;
}

const disabled = (el: HTMLElement): boolean =>
  el.matches(":disabled, [aria-disabled='true']") || el.closest("fieldset:disabled") !== null;

/** What the three numbers should be for the current state, and write them when they changed. */
function write(el: HTMLElement, m: Motion): void {
  const lift = -LIFT * m.h * (1 - m.p) + PLATE * m.p;
  const text = `${lift.toFixed(2)}|${m.rx.toFixed(2)}|${m.ry.toFixed(2)}`;
  if (text === m.written) return;
  m.written = text;
  if (Math.abs(lift) < 0.005 && Math.abs(m.rx) < 0.005 && Math.abs(m.ry) < 0.005) {
    el.style.removeProperty("--pt");
    el.style.removeProperty("--prx");
    el.style.removeProperty("--pry");
    return;
  }
  el.style.setProperty("--pt", `${lift.toFixed(2)}px`);
  el.style.setProperty("--prx", `${m.rx.toFixed(2)}deg`);
  el.style.setProperty("--pry", `${m.ry.toFixed(2)}deg`);
}

function targets(m: Motion): { h: number; p: number; rx: number; ry: number } {
  const lifted = m.hover || m.focus;
  const lean = lifted && m.fine && m.hover && !m.pressed && !reduced();
  return {
    h: lifted ? 1 : 0,
    p: m.pressed ? 1 : 0,
    rx: lean ? -m.ty * LEAN : 0,
    ry: lean ? m.tx * LEAN : 0,
  };
}

function tick(now: number): void {
  const dt = Math.min(64, now - last);
  last = now;
  for (const el of [...moving]) {
    const m = motions.get(el);
    if (!m || !el.isConnected) {
      moving.delete(el);
      continue;
    }
    const t = targets(m);
    const a = (tau: number): number => 1 - Math.exp(-dt / tau);
    m.h += (t.h - m.h) * a(TAU.lift);
    m.p += (t.p - m.p) * a(TAU.press);
    m.rx += (t.rx - m.rx) * a(TAU.lean);
    m.ry += (t.ry - m.ry) * a(TAU.lean);
    const done =
      Math.abs(t.h - m.h) < 0.004 &&
      Math.abs(t.p - m.p) < 0.004 &&
      Math.abs(t.rx - m.rx) < 0.02 &&
      Math.abs(t.ry - m.ry) < 0.02;
    if (done) {
      m.h = t.h;
      m.p = t.p;
      m.rx = t.rx;
      m.ry = t.ry;
      moving.delete(el);
    }
    write(el, m);
  }
  frame = moving.size > 0 ? requestAnimationFrame(tick) : 0;
}

/** Something about this button changed: move it now (reduced motion) or start easing it. */
function wake(el: HTMLElement, m: Motion): void {
  if (reduced()) {
    const t = targets(m);
    m.h = t.h;
    m.p = t.p;
    m.rx = 0;
    m.ry = 0;
    moving.delete(el);
    write(el, m);
    return;
  }
  moving.add(el);
  if (frame === 0) {
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
}

/** Where the pointer is over the button, from -1 (left, top) to 1 (right, bottom). */
function aim(el: HTMLElement, m: Motion, e: PointerEvent): void {
  const box = el.getBoundingClientRect();
  if (box.width === 0 || box.height === 0) return;
  const x = ((e.clientX - box.left) / box.width) * 2 - 1;
  const y = ((e.clientY - box.top) / box.height) * 2 - 1;
  m.tx = Math.max(-1, Math.min(1, x));
  m.ty = Math.max(-1, Math.min(1, y));
}

let current: HTMLElement | null = null;

function onOver(e: PointerEvent): void {
  const el = owner(e.target);
  if (!el || disabled(el)) return;
  const m = motion(el);
  m.fine = e.pointerType !== "touch";
  if (!m.fine) return;
  m.hover = true;
  aim(el, m, e);
  wake(el, m);
}

function onMove(e: PointerEvent): void {
  if (e.pointerType === "touch") return;
  const el = owner(e.target);
  if (!el || disabled(el)) return;
  const m = motion(el);
  if (!m.hover) {
    m.hover = true;
    m.fine = true;
  }
  aim(el, m, e);
  wake(el, m);
}

function onOut(e: PointerEvent): void {
  const el = owner(e.target);
  if (!el) return;
  if (
    e.relatedTarget instanceof Node &&
    (el.contains(e.relatedTarget) || owner(e.relatedTarget) === el)
  )
    return;
  const m = motion(el);
  m.hover = false;
  m.tx = 0;
  m.ty = 0;
  wake(el, m);
}

function onDown(e: PointerEvent): void {
  if (e.button !== 0) return;
  const el = owner(e.target);
  if (!el || disabled(el)) return;
  const m = motion(el);
  m.pressed = true;
  current = el;
  wake(el, m);
}

function release(): void {
  if (!current) return;
  const el = current;
  current = null;
  const m = motion(el);
  m.pressed = false;
  wake(el, m);
}

function onFocusIn(e: FocusEvent): void {
  const el = owner(e.target);
  if (!el || disabled(el)) return;
  if (e.target instanceof Element && !e.target.matches(":focus-visible")) return;
  const m = motion(el);
  m.focus = true;
  wake(el, m);
}

function onFocusOut(e: FocusEvent): void {
  const el = owner(e.target);
  if (!el) return;
  const m = motion(el);
  m.focus = false;
  m.pressed = false;
  wake(el, m);
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.repeat) return;
  const el = owner(e.target);
  if (!el || disabled(el)) return;
  const isButton = el.tagName === "BUTTON" || el.tagName === "LABEL";
  if (e.key !== "Enter" && !(e.key === " " && isButton)) return;
  const m = motion(el);
  m.focus = true;
  m.pressed = true;
  wake(el, m);
}

function onKeyUp(e: KeyboardEvent): void {
  const el = owner(e.target);
  if (!el) return;
  const m = motion(el);
  if (!m.pressed) return;
  m.pressed = false;
  wake(el, m);
}

/** Starts the buttons' physics for the whole document; the returned function stops it. */
export function installPress(): () => void {
  const on = <K extends keyof DocumentEventMap>(
    type: K,
    fn: (e: DocumentEventMap[K]) => void,
  ): (() => void) => {
    document.addEventListener(type, fn as EventListener, { passive: true });
    return () => document.removeEventListener(type, fn as EventListener);
  };
  const stops = [
    on("pointerover", onOver),
    on("pointermove", onMove),
    on("pointerout", onOut),
    on("pointerdown", onDown),
    on("pointerup", release),
    on("pointercancel", release),
    on("focusin", onFocusIn),
    on("focusout", onFocusOut),
    on("keydown", onKeyDown),
    on("keyup", onKeyUp),
    on("dragend", release),
  ];
  window.addEventListener("blur", release);
  return () => {
    for (const stop of stops) stop();
    window.removeEventListener("blur", release);
    if (frame !== 0) cancelAnimationFrame(frame);
    frame = 0;
    moving.clear();
  };
}
