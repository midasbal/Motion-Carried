import { useEffect, useRef } from "react";
import { animate } from "./frame.js";
import "./built-on.css";

/**
 * What the product really builds on, each named in our own type with the one thing it is used for.
 * Every name is one the README states; no logo is used.
 */
const NAMES: readonly (readonly [string, string])[] = [
  ["Stellar", "the test network it runs on"],
  ["Soroban", "the smart contracts"],
  ["OpenZeppelin Contracts for Stellar", "smart accounts and policies"],
  ["Passkeys (WebAuthn)", "the signers"],
  ["Rust", "the independent checker"],
  ["WebAssembly", "runs that checker in your browser"],
  ["Horizon", "history of classic treasuries"],
  ["Soroban RPC", "reads the chain"],
  ["Stellar Expert", "explorer links"],
];

const SPEED = 34;

function Items({ hidden }: { hidden?: boolean }) {
  return (
    <ul className="bo-list" {...(hidden ? { "aria-hidden": true } : {})}>
      {NAMES.map(([name, use]) => (
        <li className="bo-item" key={name}>
          <span className="bo-name">{name}</span>
          <span className="bo-use">{use}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * A divider between two sections: the names move slowly from right to left in a seamless loop between
 * two hairline rules, and pause while the pointer or the keyboard is on them. With reduced motion the
 * names are laid out still, in a wrapped row.
 */
export function BuiltOn() {
  const rail = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const r = rail.current;
    const t = track.current;
    if (!r || !t) return;
    let x = 0;
    let speed = SPEED;
    let paused = false;
    let width = 0;
    const measure = (): void => {
      const first = t.firstElementChild as HTMLElement | null;
      width = first?.offsetWidth ?? 0;
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(t);
    const on = (): void => {
      paused = true;
    };
    const off = (): void => {
      paused = false;
    };
    r.addEventListener("pointerenter", on);
    r.addEventListener("pointerleave", off);
    r.addEventListener("focusin", on);
    r.addEventListener("focusout", off);
    const stop = animate(r, (_now, dt) => {
      // Slows to a stop and gets going again rather than jumping.
      const target = paused ? 0 : SPEED;
      speed += (target - speed) * Math.min(1, dt / 220);
      x += (speed * dt) / 1000;
      if (width > 0 && x >= width) x -= width;
      t.style.transform = `translate3d(${(-x).toFixed(2)}px, 0, 0)`;
    });
    return () => {
      stop();
      ro.disconnect();
      r.removeEventListener("pointerenter", on);
      r.removeEventListener("pointerleave", off);
      r.removeEventListener("focusin", on);
      r.removeEventListener("focusout", off);
      t.style.transform = "";
    };
  }, []);
  return (
    <section className="bo" aria-label="Built on">
      <p className="bo-label">Built on</p>
      <div className="bo-rail" ref={rail}>
        <div className="bo-track" ref={track}>
          <Items />
          <Items hidden />
        </div>
      </div>
      <p className="bo-note">
        Motion Carried builds on these networks, standards and tools. It claims no partnership with
        any of them.
      </p>
    </section>
  );
}
