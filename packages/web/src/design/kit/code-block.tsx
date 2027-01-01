import { useEffect, useState } from "react";
import { Button } from "./button.js";
import "./code-block.css";

/**
 * CodeBlock (code-block.css): a command or a few lines of code on the ink slip, with a label above it
 * and a Copy button at the tap height that copies exactly the text shown and says whether it worked.
 * A long line scrolls inside the block (which can be reached with the keyboard), never the page.
 */
export function CodeBlock({
  code,
  label,
  testId,
}: {
  readonly code: string;
  /** What the block is: "Make a treasury", "The response". */
  readonly label?: string;
  readonly testId?: string;
}) {
  const [said, setSaid] = useState<"" | "copied" | "failed">("");
  useEffect(() => {
    if (said === "") return;
    const timer = setTimeout(() => setSaid(""), 2400);
    return () => clearTimeout(timer);
  }, [said]);
  const copy = (): void => {
    const done = navigator.clipboard?.writeText(code);
    if (done === undefined) setSaid("failed");
    else
      done.then(
        () => setSaid("copied"),
        () => setSaid("failed"),
      );
  };
  return (
    <figure className="cb" data-testid={testId}>
      <figcaption className="cb-bar">
        <span className="cb-label">{label ?? "Code"}</span>
        <span className="cb-act">
          <span className="cb-said" aria-live="polite">
            {said === "copied"
              ? "Copied"
              : said === "failed"
                ? "Could not copy: select it instead"
                : ""}
          </span>
          <Button
            press="line"
            size="s"
            aria-label={label === undefined ? "Copy the code" : `Copy: ${label}`}
            onClick={copy}
          >
            Copy
          </Button>
        </span>
      </figcaption>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard */}
      <pre className="cb-pre" tabIndex={0}>
        <code>{code}</code>
      </pre>
    </figure>
  );
}
