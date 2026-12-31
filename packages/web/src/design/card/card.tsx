import { type ReactNode, useEffect, useState } from "react";
import type { CardOutcome } from "../../data/first-minute.js";
import { DEFAULT_CHOICES, DESIGN_EVENT, DESIGN_OPTIONS } from "../options.js";
import { Minutes } from "./minutes.js";
import { type CardFace, faceOf } from "./model.js";
import { Print } from "./print.js";
import { Slip } from "./slip.js";
import "./card.css";

/** What a design is given: the face, the sentence of the state, and the way to ask again. */
export interface DesignProps {
  readonly face: CardFace;
  /** The honest sentence. Where the card has no record it is the card's words; with a record it is kept for readers who cannot see the card. */
  readonly note: ReactNode;
  /** The "Try again" control, when the state has one. */
  readonly retry: ReactNode;
}

const DESIGNS: Readonly<Record<string, (props: DesignProps) => ReactNode>> = {
  slip: Slip,
  minutes: Minutes,
  print: Print,
};

const wornDesign = (): string => {
  const id = document.documentElement.getAttribute("data-d-card") ?? DEFAULT_CHOICES.card;
  return DESIGN_OPTIONS.card.options.some((o) => o.id === id) ? id : DEFAULT_CHOICES.card;
};

/** The card design the document wears now, kept up to date while the preview changes it. */
function useCardDesign(): string {
  const [design, setDesign] = useState(wornDesign);
  useEffect(() => {
    const on = (): void => setDesign(wornDesign());
    window.addEventListener(DESIGN_EVENT, on);
    return () => window.removeEventListener(DESIGN_EVENT, on);
  }, []);
  return design;
}

/**
 * The recompute card of the first page, in whichever design is worn. The root, its state, the
 * sentence the page's claims read and the retry control are the same in every design and live
 * here; a design only decides how the record is set on the page, and a record is only set when
 * the recompute really produced one.
 */
export function CardView({
  card,
  onRetry,
}: {
  card: CardOutcome | undefined;
  onRetry: () => void;
}) {
  const design = useCardDesign();
  const face = faceOf(card);
  const Design = DESIGNS[design] ?? Slip;
  const note =
    face.record === undefined ? (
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
      <button type="button" data-testid="landing-card-retry" onClick={onRetry}>
        Try again
      </button>
      {face.why !== undefined && <span className="rc-why">{face.why}</span>}
    </p>
  ) : null;
  return (
    <section
      className={`rc rc-${design}`}
      data-testid="landing-card"
      data-state={face.state}
      data-tone={face.tone}
      aria-live="polite"
    >
      <Design face={face} note={note} retry={retry} />
    </section>
  );
}
