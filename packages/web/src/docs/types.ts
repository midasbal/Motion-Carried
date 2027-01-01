import type { ReactNode } from "react";

/** One titled part of a topic: its id is the anchor and the entry in "On this page". */
export interface DocSection {
  /** Lower case letters, digits and hyphens: the part of the address after the #. */
  readonly id: string;
  /** Short: it is also the line in "On this page". */
  readonly title: string;
  readonly body: ReactNode;
}
