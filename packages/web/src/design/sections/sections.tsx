import "./base.css";
import { Books } from "./books.js";
import { Checks } from "./checks.js";
import { Currents } from "./currents.js";
import { Doors } from "./doors.js";
import { Features } from "./features.js";
import { How } from "./how.js";
import { Closing } from "./laurel.js";
import { Standing } from "./standing.js";

/**
 * The sections of the first page between the film and the verify box. This file is the one the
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

/** What follows the verify box. */
export function SectionsAfter() {
  return (
    <div className="lp">
      <Closing />
    </div>
  );
}
