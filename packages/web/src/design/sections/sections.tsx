import { Books } from "./books.js";
import { BuiltOn } from "./built-on.js";
import { Checks } from "./checks.js";
import { Currents } from "./currents.js";
import { Doors } from "./doors.js";
import { Features } from "./features.js";
import { How } from "./how.js";
import { Closing } from "./laurel.js";
import { Slip } from "./slip.js";
import { Statement } from "./statement.js";
import "./base.css";

/**
 * The sections of the first page between the film and the verify box. This file is the one the
 * landing loads after its first paint (as its own chunk), so none of the drawings below delay the
 * hero or the card.
 */
export function SectionsBefore() {
  return (
    <div className="lp" data-testid="landing-sections">
      <BuiltOn />
      <Statement />
      <How />
      <Features />
      <Checks />
      <Books />
      <Slip />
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
