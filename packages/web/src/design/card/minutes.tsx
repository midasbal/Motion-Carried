import type { CSSProperties } from "react";
import type { DesignProps } from "./card.js";
import type { Fact } from "./model.js";

/** Four findings and the closing line: the five things the minutes set down, in turn. */
const STEPS = 5;

const at = (i: number): CSSProperties => ({ "--i": i, "--n": STEPS }) as CSSProperties;

const factOf = (facts: readonly Fact[], id: Fact["id"]): Fact | undefined =>
  facts.find((f) => f.id === id);

/**
 * The minutes of a motion: what was found, one sentence to a finding with its figures in the
 * mono face, and the result as the large closing line, signed by this device. Where nothing was
 * recomputed there are no findings to set down, only the card's own words.
 */
export function Minutes({ face, note, retry }: DesignProps) {
  const proposal = factOf(face.facts, "proposal");
  const digest = factOf(face.facts, "digest");
  const signatures = factOf(face.facts, "signatures");
  const chain = factOf(face.facts, "chain");
  const record = face.record;
  return (
    <article className="sheet">
      <header className="sheet-head">
        <span>Minutes of the check</span>
        <span className="sheet-status" data-tone={face.tone}>
          {face.status}
        </span>
      </header>
      {record === undefined || face.figure === undefined ? (
        <div className="sheet-body">
          {note}
          {retry}
        </div>
      ) : (
        <>
          <ol className="clauses">
            <li style={at(0)}>
              The proposal's id, <code title={proposal?.full}>{proposal?.value}</code>, was
              recomputed here from the bytes the pool sent.
            </li>
            <li style={at(1)}>
              Each signer approved the digest <code title={digest?.full}>{digest?.value}</code>, and{" "}
              <b>{signatures?.value}</b> verify against it.
            </li>
            <li style={at(2)}>
              A second implementation, in Rust, run here as WebAssembly, agrees on{" "}
              <b>
                {face.figure.agree} of {face.figure.of}
              </b>{" "}
              comparisons.
            </li>
            <li style={at(3)}>
              {record.chain.kind === "on-chain" ? (
                <>
                  The payment is on the chain, in <code>{chain?.value}</code>.
                </>
              ) : record.chain.kind === "not-run" ? (
                "The proposal has not run yet, so there was no payment to compare with the chain."
              ) : (
                "The chain was not read, so the pool's answer was not compared with it."
              )}
            </li>
          </ol>
          {note}
          {retry}
          <div className="sheet-close" data-rule style={at(4)}>
            <p className="closing" data-long={(face.closing ?? "Recomputed").length > 8}>
              <span>{face.closing ?? "Recomputed"}.</span>
            </p>
            <p className="signed">
              <span className="hand-sign">recomputed here</span>
              <svg
                className="sign-stroke"
                viewBox="0 0 220 12"
                aria-hidden="true"
                focusable="false"
              >
                <path pathLength="1" d="M2 7 C 40 2, 80 10, 120 5 S 190 8, 218 3" />
              </svg>
            </p>
            <p className="sign-note">Checked on this device, not taken on the pool's word.</p>
          </div>
        </>
      )}
    </article>
  );
}
