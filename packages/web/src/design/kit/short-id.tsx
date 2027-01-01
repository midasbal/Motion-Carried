import { useEffect, useState } from "react";
import { Link } from "../../router.js";
import { Button } from "./button.js";
import { shortOf } from "./values.js";
import "./short-id.css";

/**
 * ShortId (short-id.css): a long id or address shown by its two ends (GD3DW...WECK4, 00188b1a...0cd2)
 * in the mono face, the whole value in its title and for a screen reader, with a Copy button that
 * copies the whole value and says "Copied" in place. It may be a link to the value's own page.
 */

export function ShortId({
  value,
  label,
  href,
  head = 5,
  tail = 5,
  copy = true,
}: {
  readonly value: string;
  /** What the value is, for the copy button and a screen reader: "payee address". */
  readonly label: string;
  readonly href?: string;
  readonly head?: number;
  readonly tail?: number;
  readonly copy?: boolean;
}) {
  const [said, setSaid] = useState<"" | "copied" | "failed">("");
  useEffect(() => {
    if (said === "") return;
    const timer = setTimeout(() => setSaid(""), 2400);
    return () => clearTimeout(timer);
  }, [said]);
  const text = (
    <>
      <span aria-hidden="true">{shortOf(value, head, tail)}</span>
      <span className="sr-only">{value}</span>
    </>
  );
  return (
    <span className="si">
      {href === undefined ? (
        <code className="si-v" title={value}>
          {text}
        </code>
      ) : (
        <Link className="si-v si-link" href={href} title={value}>
          {text}
        </Link>
      )}
      {copy && (
        <Button
          press="line"
          size="s"
          aria-label={`Copy the whole ${label}`}
          onClick={() => {
            const done = navigator.clipboard?.writeText(value);
            if (done === undefined) setSaid("failed");
            else
              done.then(
                () => setSaid("copied"),
                () => setSaid("failed"),
              );
          }}
        >
          Copy
        </Button>
      )}
      {copy && (
        <span className="si-said" aria-live="polite">
          {said === "copied"
            ? "Copied"
            : said === "failed"
              ? "Could not copy: select it instead"
              : ""}
        </span>
      )}
    </span>
  );
}
