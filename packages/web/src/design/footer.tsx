import { type ReactNode, useEffect, useRef } from "react";
import { app } from "../data/app.js";
import { referenceLink, watchRefusalLink } from "../data/reference.js";
import { LAB_ENABLED } from "../lab/enabled.js";
import { useGuide } from "../pages/guide.js";
import { Link } from "../router.js";
import { SectionLink } from "./anchor.js";
import { clamp01, ease, follow, setVar } from "./sections/frame.js";
import { Wordmark } from "./wordmark.js";
import "./footer.css";

/**
 * The foot of every page: one warm gold plane (the only full-width colour on the page) with, on its
 * left, a line, two sentences about the product and the main button, and on its right four short
 * columns of plain links; under a hairline, the small print; and at the very bottom the name, huge in
 * the wordmark's own style, rising in from below as the end of the page is reached and bleeding off
 * its bottom edge. Every link is to a page or section that exists. A link that leaves this site (the
 * example treasury lives on the hosted site when this is not it) carries a small outward arrow.
 */

/** The one name the page's copyright line gives: exactly as the LICENSE file does. */
const COPYRIGHT = "Copyright (c) 2026 Taylan Bal and S. Berke Turgut";

function Arrow({ out }: { readonly out?: boolean }) {
  return (
    <svg
      className={out ? "ft-out" : "ft-arrow"}
      viewBox="0 0 12 12"
      aria-hidden="true"
      focusable="false"
    >
      {out ? (
        <path d="M3.2 8.8 8.8 3.2M4 3.2h4.8V8" />
      ) : (
        <path d="M1.8 6h8.4M6.6 2.4 10.2 6 6.6 9.6" />
      )}
    </svg>
  );
}

/** A link in a column: inside the app a `Link`, and a plain link with the outward arrow when it goes to the hosted site. */
function Out({ href, hosted, children }: { href: string; hosted: boolean; children: ReactNode }) {
  return hosted ? (
    <a href={href}>
      {children}
      <Arrow out />
    </a>
  ) : (
    <Link href={href}>{children}</Link>
  );
}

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
  const mark = useRef<HTMLDivElement>(null);
  const origin = window.location.origin;
  const example = referenceLink(origin);
  const watch = watchRefusalLink(origin);
  const net = networkLines();

  // The name rises as the foot comes into view, and sinks back as it leaves: a function of the scroll position.
  useEffect(() => {
    const el = mark.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--fr", ease(clamp01((vh - box.top) / box.height)));
    });
  }, []);

  return (
    <footer className="ft" data-testid="site-footer">
      <div className="ft-in">
        <div className="ft-top">
          <div className="ft-lead">
            <p className="ft-line">Your device reads it first.</p>
            <p className="ft-text">
              Motion Carried is a shared treasury for Stellar teams. Each signer's own device
              rebuilds a payout from its raw data before they approve it, and the books are checked
              against Stellar.
            </p>
            <Link
              className="ft-cta"
              href="/create"
              data-testid="footer-make"
              onClick={() => guide.start("own")}
            >
              Make your own treasury
              <Arrow />
            </Link>
          </div>

          <div className="ft-cols">
            <nav aria-labelledby="ft-product">
              <p className="ft-label" id="ft-product">
                Product
              </p>
              <ul>
                <li>
                  <Link href="/create" onClick={() => guide.start("own")}>
                    Make your own treasury
                  </Link>
                </li>
                {example && (
                  <li>
                    <Out href={example.href} hosted={example.hosted}>
                      The example treasury
                    </Out>
                  </li>
                )}
                {watch && (
                  <li>
                    <Out href={watch.href} hosted={watch.hosted}>
                      Watch your device catch a lie
                    </Out>
                  </li>
                )}
              </ul>
            </nav>

            <nav aria-labelledby="ft-learn">
              <p className="ft-label" id="ft-learn">
                Learn
              </p>
              <ul>
                <li>
                  <SectionLink id="how-it-works">How it works</SectionLink>
                </li>
                <li>
                  <SectionLink id="the-checks">The checks</SectionLink>
                </li>
                <li>
                  <SectionLink id="the-books">The books</SectionLink>
                </li>
                <li>
                  <SectionLink id="questions">Questions</SectionLink>
                </li>
              </ul>
            </nav>

            <nav aria-labelledby="ft-more" data-testid="more-pages">
              <p className="ft-label" id="ft-more">
                More pages
              </p>
              <ul>
                <li>
                  <Link href="/verify">Verify a file</Link>
                </li>
                <li>
                  <Link href="/tokens">Read tokens</Link>
                </li>
                <li>
                  <Link href="/passkey">Register a passkey</Link>
                </li>
                <li>
                  <Link href="/inspect">Inspect a mainnet account</Link>
                </li>
                <li>
                  <Link href="/create/resume">Finish a creation</Link>
                </li>
                {LAB_ENABLED && (
                  <>
                    <li>
                      <Link href="/lab/passkeys">Lab: passkeys</Link>
                    </li>
                    <li>
                      <Link href="/lab/wallet">Lab: wallet</Link>
                    </li>
                  </>
                )}
              </ul>
            </nav>

            <div data-testid="network">
              <p className="ft-label">Network</p>
              <ul>
                {net ? (
                  <>
                    <li className="ft-net">
                      <span className="ft-dot" aria-hidden="true" />
                      {net.network}
                    </li>
                    <li className="ft-net">
                      <span className="ft-dot" data-read="" aria-hidden="true" />
                      <Link href="/inspect">Mainnet: read only</Link>
                    </li>
                    <li className="ft-pool">
                      Pool:{" "}
                      {net.pool.split(/(?<=[.-])/).map((part, i) => (
                        // The address breaks after its dots and dashes, not in the middle of a word.
                        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a fixed string never reorder
                        <span key={i}>
                          {part}
                          <wbr />
                        </span>
                      ))}
                    </li>
                  </>
                ) : (
                  <li className="ft-pool">Not configured</li>
                )}
              </ul>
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

        <div className="ft-mark" ref={mark} aria-hidden="true">
          <Wordmark testId="footer-wordmark" />
        </div>
      </div>
    </footer>
  );
}
