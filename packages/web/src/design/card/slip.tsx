import type { CSSProperties, ReactNode } from "react";
import type { CardFace } from "./model.js";

/** What the slip is given: the face, the sentence of the state, and the way to ask again. */
export interface SlipProps {
  readonly face: CardFace;
  /** The honest sentence. Where the card has no record it is the card's words; with a record it is kept for readers who cannot see the card. */
  readonly note: ReactNode;
  /** The "Try again" control, when the state has one. */
  readonly retry: ReactNode;
}

/** Three lines of the record and the large figure: the four things the slip writes, in turn, as the film closes. */
const STEPS = 4;

const at = (i: number): CSSProperties => ({ "--i": i, "--n": STEPS }) as CSSProperties;

/**
 * The dark notched slip: the verification record of the reference payout. It lies tilted in the
 * scene when it arrives and settles flat as the film ends (the film's `--set`); its lines are written
 * one after another as the recompute completes (`--rp`), and the independent check's result is its one
 * large figure. Whatever the recompute did not produce stays an empty line: a value is only ever set
 * from the record, and the figure only when the check really ran.
 */
export function Slip({ face, note, retry }: SlipProps) {
  const rows = face.facts.filter((f) => f.id !== "signatures");
  // With a record the corner counts the comparisons the check made; a chain that was not read says so instead.
  const counted = face.record !== undefined && face.state === "done";
  const corner = counted ? `${face.record?.checks} checks` : face.status;
  const tone = counted ? "muted" : face.tone;
  return (
    <div className="slip">
      <header className="slip-head">
        <span>Verification record</span>
        <span className="slip-corner" data-tone={tone}>
          {corner}
        </span>
      </header>
      <div className="slip-hair" aria-hidden="true" />
      <dl className="slip-rows">
        {rows.map((f, i) => (
          <div className="srow" key={f.id} style={at(i)}>
            <dt>{f.label}</dt>
            <dd className={f.value === undefined ? "empty" : undefined}>
              <code title={f.full}>{f.value ?? ""}</code>
            </dd>
          </div>
        ))}
      </dl>
      <div className="slip-tear" data-rule aria-hidden="true" />
      <div className="slip-result">
        {face.figure !== undefined && (
          <div className="slip-fig" style={at(3)}>
            <p className="slip-fig-label">Independent check</p>
            <p className="slip-fig-num">
              {face.figure.agree} / {face.figure.of}
            </p>
          </div>
        )}
        {note}
        {retry}
      </div>
      {face.state === "done" && (
        <>
          <div className="slip-hair" aria-hidden="true" />
          <p className="slip-fine">
            Recomputed on this device from the bytes the pool sent, not taken on the pool's word.
          </p>
        </>
      )}
    </div>
  );
}
