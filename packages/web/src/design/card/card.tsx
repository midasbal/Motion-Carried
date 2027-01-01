import type { CardOutcome } from "../../data/first-minute.js";
import { Button } from "../kit/button.js";
import { faceOf } from "./model.js";
import { Slip } from "./slip.js";
import "./card.css";

/**
 * The recompute card of the first page: the dark notched slip. The root, its state, the sentence the
 * page's claims read and the retry control live here; the slip only decides how the record is set on
 * the page, and a record is only set when the recompute really produced one.
 */
export function CardView({
  card,
  onRetry,
}: {
  card: CardOutcome | undefined;
  onRetry: () => void;
}) {
  const face = faceOf(card);
  // The sentence is written on the card wherever the record does not already say it: no record, or a chain that was not read.
  const note =
    face.record === undefined || face.state === "chain" ? (
      <p className="rc-text" data-testid="landing-card-text">
        {face.text}
      </p>
    ) : (
      <p className="sr-only" data-testid="landing-card-text">
        {face.text}
      </p>
    );
  const retry = face.retry ? (
    <p className="rc-retry">
      <Button press="line" size="s" data-testid="landing-card-retry" onClick={onRetry}>
        Try again
      </Button>
      {face.why !== undefined && !face.text.includes(face.why) && (
        <span className="rc-why">{face.why}</span>
      )}
    </p>
  ) : null;
  return (
    <section
      className="rc"
      data-testid="landing-card"
      data-state={face.state}
      data-tone={face.tone}
      aria-live="polite"
    >
      <Slip face={face} note={note} retry={retry} />
    </section>
  );
}
