import { referenceLink } from "../data/reference.js";
import { Arrow, ButtonLink, Index, IndexRow, Stamp } from "../design/kit/index.js";
import { usePath } from "../router.js";
import "../design/not-found.css";

/**
 * The page for an address that leads nowhere: what happened in plain words, the way back, and the
 * pages a visitor was most likely looking for. It reads nothing and sends nothing. The header and the
 * foot are the frame's, as on every page.
 */
export function NotFoundPage() {
  const path = usePath();
  const example = referenceLink(window.location.origin);
  return (
    <main data-state="error" className="nf" aria-labelledby="nf-title">
      <div className="nf-in">
        <Stamp shape="box" tone="critical" className="nf-stamp" hidden>
          Not found
        </Stamp>
        <h1 id="nf-title" className="nf-title">
          There is no page at this address.
        </h1>
        <p className="nf-lead">
          <code className="nf-path">{path}</code> is not one of this app's pages. It may be
          mistyped, or from an older link. Nothing was read or sent.
        </p>
        <p className="nf-back">
          <ButtonLink href="/" data-testid="not-found-home">
            Back to the first page <Arrow />
          </ButtonLink>
        </p>
      </div>
      <nav className="nf-doors" aria-labelledby="nf-doors">
        <p className="nf-label" id="nf-doors">
          Or go straight to
        </p>
        <Index>
          {example && (
            <IndexRow href={example.href} hosted={example.hosted} testId="not-found-example">
              The example treasury
            </IndexRow>
          )}
          <IndexRow href="/verify" testId="not-found-verify">
            Verify a file
          </IndexRow>
          <IndexRow href="/create" testId="not-found-create">
            Make your own treasury
          </IndexRow>
          <IndexRow href="/create/resume" testId="not-found-resume">
            Finish a treasury you started
          </IndexRow>
        </Index>
      </nav>
    </main>
  );
}
