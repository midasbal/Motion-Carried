import type { CSSProperties } from "react";
import type { DesignProps } from "./card.js";
import { patternRings } from "./print-pattern.js";

/** The pattern's rings, four facts and the figure: written in turn as the film closes. */
const STEPS = 5;

const at = (i: number): CSSProperties => ({ "--i": i, "--n": STEPS }) as CSSProperties;

const half = (hex: string): readonly [string, string] => {
  const mid = Math.ceil(hex.length / 2);
  return [hex.slice(0, mid), hex.slice(mid)];
};

/**
 * A certificate of the recompute: a roundel engraved from the digest (the same digest always
 * draws the same pattern, one changed byte draws another) with the independent check's result at
 * its centre, and the full id and digest set out in two lines each. Where nothing was recomputed
 * the roundel is an empty ring and there is nothing to engrave.
 */
export function Print({ face, note, retry }: DesignProps) {
  const proposal = face.facts.find((f) => f.id === "proposal");
  const digest = face.facts.find((f) => f.id === "digest");
  const signatures = face.facts.find((f) => f.id === "signatures");
  const chain = face.facts.find((f) => f.id === "chain");
  const digestFull = digest?.full;
  const rings = digestFull === undefined ? [] : patternRings(digestFull);
  return (
    <article className="plate">
      <header className="plate-head">
        <span>Verification record</span>
        <span className="plate-status" data-tone={face.tone}>
          {face.status}
        </span>
      </header>
      <div className="plate-body">
        <figure className="roundel">
          <svg viewBox="0 0 200 200" aria-hidden="true" focusable="false">
            <circle className="roundel-rim" cx="100" cy="100" r="98" />
            {rings.map((ring) => (
              <path key={ring.id} d={ring.d} pathLength="1" style={at(ring.order * 0.4)} />
            ))}
            <circle className="roundel-core" cx="100" cy="100" r="40" />
          </svg>
          {face.figure !== undefined && (
            <figcaption style={at(4.6)}>
              <b>{face.figure.agree}</b>
              <span>of {face.figure.of}</span>
            </figcaption>
          )}
        </figure>
        <div className="plate-text">
          {face.record === undefined ? (
            <>
              {note}
              {retry}
            </>
          ) : (
            <>
              <dl className="plate-facts">
                <div style={at(1.2)}>
                  <dt>{proposal?.label}</dt>
                  <dd>
                    <code title={proposal?.full}>
                      {half(proposal?.full ?? "").map((line, k) => (
                        <span key={line} data-line={k}>
                          {line}
                        </span>
                      ))}
                    </code>
                  </dd>
                </div>
                <div style={at(2)}>
                  <dt>{digest?.label}</dt>
                  <dd>
                    <code title={digest?.full}>
                      {digest?.full === undefined ? (
                        <span>{digest?.value}</span>
                      ) : (
                        half(digest.full).map((line, k) => (
                          <span key={line} data-line={k}>
                            {line}
                          </span>
                        ))
                      )}
                    </code>
                  </dd>
                </div>
                <div className="plate-pair" style={at(3)}>
                  <dt>{signatures?.label}</dt>
                  <dd>
                    <code>{signatures?.value}</code>
                  </dd>
                </div>
                <div className="plate-pair" style={at(3.6)}>
                  <dt>{chain?.label}</dt>
                  <dd>
                    <code>{chain?.value ?? "not read"}</code>
                  </dd>
                </div>
              </dl>
              {note}
              {retry}
            </>
          )}
        </div>
      </div>
      {face.record !== undefined && (
        <div className="plate-fine" data-rule>
          <p>Recomputed on this device just now, from the bytes the pool sent.</p>
          <p>The pattern is drawn from the digest: one changed byte draws a different picture.</p>
        </div>
      )}
    </article>
  );
}
