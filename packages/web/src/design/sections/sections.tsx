import "./base.css";
import { Books } from "./books.js";
import { Checks } from "./checks.js";
import { Closing } from "./closing.js";
import { Currents } from "./currents.js";
import { Doors } from "./doors.js";
import { Faq } from "./faq.js";
import { Features } from "./features.js";
import { How } from "./how.js";
import { Standing } from "./standing.js";
import { Verify } from "./verify.js";

/**
 * The sections of the first page between the film and Verify. This file is the one the
 * landing loads after its first paint (as its own chunk), so none of the drawings below delay the
 * hero or the card.
 */
export function SectionsBefore() {
  return (
    <div className="lp" data-testid="landing-sections">
      <How />
      <Features />
      <Standing />
      <Checks />
      <Books />
      <Currents />
      <Doors />
    </div>
  );
}

/** Verify, the questions and the close: what follows the sections above. */
export function SectionsAfter() {
  return (
    <div className="lp">
      <Verify />
      <Faq />
      <Closing />
    </div>
  );
}
