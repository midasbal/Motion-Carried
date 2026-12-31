import { REFERENCE_TREASURY } from "../../data/reference.js";
import { useGuide } from "../../pages/guide.js";
import { Link } from "../../router.js";

/** What both finales of the close share: the line under the headline and the two ways on. */

/** The one line under the headline, said the same way in both finales. */
export const CLOSING_LEAD =
  "Set up a shared treasury in your browser, with passkeys as signers. It runs on the test network, so nothing real is at stake.";

/** The main button: it opens the create page and starts the guided walk, in both finales. */
export function StartButton() {
  const guide = useGuide();
  return (
    <Link className="pill" href="/create" onClick={() => guide.start("own")}>
      Make your own <span className="pill-arrow">&rarr;</span>
    </Link>
  );
}

/** The quiet way in: the same route on the example treasury, read only. Only when there is an example treasury to read. */
export function WalkLink() {
  const guide = useGuide();
  if (REFERENCE_TREASURY === undefined) return null;
  return (
    <Link
      className="link-line cl-walk"
      href="/"
      onClick={() => guide.start("twin")}
      data-testid="closing-walk"
    >
      or walk it read only
    </Link>
  );
}
