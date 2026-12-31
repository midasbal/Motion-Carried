import type { CSSProperties } from "react";
import { heroBytes } from "../hero/bytes.js";
import type { DesignProps } from "./card.js";

/** The signed bytes of the reference payout as hex, set as the slip's microprint along its foot. */
const MICROPRINT = Array.from(heroBytes(), (b) => b.toString(16).padStart(2, "0")).join("");

/** Four facts and the figure: the five things the slip writes, in turn, as the film closes. */
const STEPS = 5;

const at = (i: number): CSSProperties => ({ "--i": i, "--n": STEPS }) as CSSProperties;

/**
 * A printed slip with a perforated tear line and a notch cut from each side where it runs. It lies
 * tilted in the scene when it arrives and settles flat as the visitor scrolls to it (the film's
 * `--set`); its blanks are filled in by the recompute, one after another (`--rp`), and the result
 * of the independent check is its one large figure. Where nothing was checked the blanks stay empty.
 */
export function Slip({ face, note, retry }: DesignProps) {
  return (
    <div className="slip">
      <header className="slip-head">
        <span>Verification record</span>
        <span className="slip-status" data-tone={face.tone}>
          {face.status}
        </span>
      </header>
      <dl className="slip-facts">
        {face.facts.map((f, i) => (
          <div className="fact" key={f.id} style={at(i)}>
            <dt>{f.label}</dt>
            <dd>
              <code title={f.full}>{f.value ?? ""}</code>
            </dd>
          </div>
        ))}
      </dl>
      <div className="slip-tear" data-rule aria-hidden="true" />
      {face.figure === undefined ? (
        <div className="slip-body">
          {note}
          {retry}
        </div>
      ) : (
        <div className="slip-body">
          <div className="figure" style={at(4)}>
            <p className="figure-label">Independent check</p>
            <p className="figure-num">
              <b>{face.figure.agree}</b>
              <span>of</span>
              <b>{face.figure.of}</b>
            </p>
            <svg
              className="figure-stroke"
              viewBox="0 0 260 14"
              aria-hidden="true"
              focusable="false"
            >
              <path pathLength="1" d="M3 9 C 50 3, 96 12, 150 6 S 230 10, 257 4" />
            </svg>
          </div>
          <p className="figure-what">
            comparisons agree, made by a second implementation in Rust, run here as WebAssembly
          </p>
          {note}
          {retry}
        </div>
      )}
      <div className="slip-fine">
        {face.record !== undefined && (
          <p>Recomputed on this device just now, from the bytes the pool sent.</p>
        )}
        <p className="slip-micro" aria-hidden="true">
          {MICROPRINT}
        </p>
      </div>
    </div>
  );
}
