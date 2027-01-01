import { useEffect, useRef } from "react";
import { app } from "../data/app.js";
import { referenceLink, watchRefusalLink } from "../data/reference.js";
import { LAB_ENABLED } from "../lab/enabled.js";
import { useGuide } from "../pages/guide.js";
import { Link } from "../router.js";
import { Arrow, ButtonLink } from "./kit/button.js";
import { Index, IndexRow } from "./kit/index-row.js";
import { LEDGER } from "./ledger.js";
import { Key } from "./marks.js";
import { clamp01, ease, enter, follow, setVar } from "./sections/frame.js";
import { Wordmark } from "./wordmark.js";
import "./marks.css";
import "./footer.css";

/**
 * The foot of every page, the index of the ledger, on the ink: the hero's dark slip grown to the full
 * width, with its notched top edge. On the left, the line the page ends on with its key phrase
 * underlined by hand, two plain sentences and the main button. Then the ledger's index: every sheet of
 * the first page as a row (its colour, its name, a dotted leader and its tab number), the app's own
 * pages in the same style, and the network record. Under a hairline, the colophon in one line of small
 * mono, and at the very end the name as the stamp it is on the header, pressed in as the end of the
 * page arrives. The whole foot fits one laptop window (1366 by 768) and one desktop window.
 */

/** The one line the page's copyright gives: exactly as the LICENSE file does. */
const COPYRIGHT = "Copyright (c) 2026 Taylan Bal and S. Berke Turgut";

/** The network the app is set to, in words, and the pool it reads. */
function networkLines(): { readonly network: string; readonly pool: string } | undefined {
  if (!("env" in app)) return undefined;
  const name = app.env.network.name;
  let pool = "none configured";
  if (app.env.poolUrl) {
    try {
      pool = new URL(app.env.poolUrl).host;
    } catch {
      pool = app.env.poolUrl;
    }
  }
  return { network: name === "testnet" ? "Stellar test network" : `Stellar ${name}`, pool };
}

export function Footer() {
  const guide = useGuide();
  const line = useRef<HTMLHeadingElement>(null);
  const sign = useRef<HTMLDivElement>(null);
  const origin = window.location.origin;
  const example = referenceLink(origin);
  const watch = watchRefusalLink(origin);
  const net = networkLines();
  // The Verify sheet is on the first page only where there is an example treasury to check.
  const sheets = LEDGER.filter((s) => s.id !== "verify" || example !== undefined);

  // The underline is drawn as the foot comes up the window, and the stamp is pressed as the end of the page arrives.
  // Both are functions of the scroll position, so they run backwards when scrolling up.
  useEffect(() => {
    const head = line.current;
    const mark = sign.current;
    const stops: Array<() => void> = [];
    if (head)
      stops.push(
        follow(head, (box, vh) => setVar(head, "--fd", ease(enter(box.top, vh, 0.96, 0.7)))),
      );
    if (mark)
      stops.push(
        follow(mark, (box, vh) => {
          // Begins when half the name is in the window and is done when all of it is.
          const seen = (vh - box.top - box.height * 0.5) / (box.height * 0.6);
          setVar(mark, "--fs", ease(clamp01(seen)));
        }),
      );
    return () => {
      for (const stop of stops) stop();
    };
  }, []);

  return (
    <footer className="ft" data-testid="site-footer">
      <svg className="ft-perf" aria-hidden="true" focusable="false">
        <defs>
          <pattern id="ft-perf" width="34" height="8" patternUnits="userSpaceOnUse">
            <circle cx="17" cy="0" r="6" />
          </pattern>
        </defs>
        <rect width="100%" height="8" fill="url(#ft-perf)" />
      </svg>
      <div className="ft-in">
        <div className="ft-main">
          <div className="ft-lead">
            <h2 className="ft-line" ref={line}>
              Your device <Key>reads it first</Key>.
            </h2>
            <p className="ft-says">
              Motion Carried is a shared treasury for Stellar teams. Each signer's own device
              rebuilds a payout from its raw data before they approve it, and the books are checked
              against Stellar.
            </p>
            <ButtonLink
              className="ft-cta"
              href="/create"
              data-testid="footer-make"
              onClick={() => guide.start("own")}
            >
              Make your own treasury
              <Arrow />
            </ButtonLink>
          </div>

          <nav className="ft-col" aria-labelledby="ft-sheets" data-testid="ledger-index">
            <p className="ft-label" id="ft-sheets">
              The sheets
            </p>
            <Index>
              {sheets.map((s) => (
                <IndexRow key={s.id} sheet={s} testId={`ledger-${s.id}`}>
                  {s.name}
                </IndexRow>
              ))}
            </Index>
          </nav>

          <div className="ft-col ft-side">
            <nav aria-labelledby="ft-pages" data-testid="more-pages">
              <p className="ft-label" id="ft-pages">
                The pages
              </p>
              <Index>
                {example && (
                  <IndexRow href={example.href} hosted={example.hosted} testId="page-example">
                    The example treasury
                  </IndexRow>
                )}
                {watch && (
                  <IndexRow href={watch.href} hosted={watch.hosted} testId="page-catch-a-lie">
                    Watch your device catch a lie
                  </IndexRow>
                )}
                <IndexRow href="/verify" testId="page-verify">
                  Verify a file
                </IndexRow>
                <IndexRow href="/tokens" testId="page-tokens">
                  Open a private treasury
                </IndexRow>
                <IndexRow href="/passkey" testId="page-passkey">
                  Add a passkey
                </IndexRow>
                <IndexRow href="/inspect" testId="page-inspect">
                  Look up a real account
                </IndexRow>
                <IndexRow href="/create/resume" testId="page-resume">
                  Finish a treasury you started
                </IndexRow>
                {LAB_ENABLED && (
                  <>
                    <IndexRow href="/lab/passkeys" testId="page-lab-passkeys">
                      Lab: passkeys
                    </IndexRow>
                    <IndexRow href="/lab/wallet" testId="page-lab-wallet">
                      Lab: wallet
                    </IndexRow>
                  </>
                )}
              </Index>
            </nav>

            <div className="ft-record" data-testid="network">
              <p className="ft-label">Network record</p>
              <div className="ft-tear" aria-hidden="true" />
              {net ? (
                <dl>
                  <div>
                    <dt>Signs on</dt>
                    <dd>{net.network}</dd>
                  </div>
                  <div>
                    <dt>Reads</dt>
                    <dd>
                      <Link href="/inspect">Mainnet, read only</Link>
                    </dd>
                  </div>
                  <div>
                    <dt>Pool</dt>
                    <dd>
                      {net.pool.split(/(?<=\.)/).map((part, i) => (
                        // The address breaks after its dots, never in the middle of a word.
                        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a fixed string never reorder
                        <span key={i}>
                          {part}
                          <wbr />
                        </span>
                      ))}
                    </dd>
                  </div>
                </dl>
              ) : (
                <p className="ft-none">Not configured</p>
              )}
            </div>
          </div>
        </div>

        <hr className="ft-rule" />
        <p className="ft-legal">
          <span>{COPYRIGHT}</span>
          <span>Built for Stellar Hacks: Full Orbit</span>
          <span>Test network only</span>
          <span>Not financial advice</span>
        </p>

        <div className="ft-sign" ref={sign} aria-hidden="true">
          <Wordmark testId="footer-wordmark" />
        </div>
      </div>
    </footer>
  );
}
