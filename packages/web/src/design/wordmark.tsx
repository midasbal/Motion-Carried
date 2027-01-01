/**
 * The product's name as the header shows it: "Motion Carried" in the display face, with one detail
 * that the chosen wordmark gives it (a line under Carried, Carried in the accent colour, two
 * weights, or a thin box round Carried). The detail is all CSS on the two words below; the text is
 * the name, so it reads the same to a screen reader and with styles off. The header's two states
 * and the foot each hold one, so each gives its own test id.
 */
export function Wordmark({ testId = "wordmark" }: { readonly testId?: string }) {
  return (
    <strong className="wordmark" data-testid={testId}>
      <span className="wm-a">Motion</span> <span className="wm-b">Carried</span>
    </strong>
  );
}
