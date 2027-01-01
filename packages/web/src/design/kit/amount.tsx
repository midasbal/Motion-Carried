import { grouped } from "./values.js";
import "./amount.css";

/**
 * Amount (amount.css): a sum with its unit, in tabular figures, grouped in thousands, with trailing
 * zeros after the point left out. `fromStroops` turns the chain's whole number of the smallest unit
 * (seven decimals) into that text. A movement in or out may carry its sign: out is shown with a
 * minus and the ink, in with a plus and the success colour, and the words beside it say which.
 */

export function Amount({
  value,
  unit,
  sign,
  size = "m",
}: {
  /** Decimal text, as fromStroops gives it. */
  readonly value: string;
  /** XLM, or a token's code. */
  readonly unit: string;
  readonly sign?: "in" | "out";
  readonly size?: "s" | "m" | "l";
}) {
  const mark = sign === "in" ? "+" : sign === "out" ? "-" : value.startsWith("-") ? "-" : "";
  return (
    <span className="am" data-sign={sign} data-size={size === "m" ? undefined : size}>
      <span className="am-n">
        {mark}
        {grouped(value)}
      </span>
      <span className="am-u">{unit}</span>
    </span>
  );
}
