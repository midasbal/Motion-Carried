import { type ReactNode, useEffect, useRef } from "react";
import { app } from "../data/app.js";
import { referenceLink, watchRefusalLink } from "../data/reference.js";
import { LAB_ENABLED } from "../lab/enabled.js";
import { useGuide } from "../pages/guide.js";
import { Link } from "../router.js";
import { SectionLink } from "./anchor.js";
import { LEDGER } from "./ledger.js";
import { Key } from "./marks.js";
import { clamp01, ease, enter, follow, setVar } from "./sections/frame.js";
import { Wordmark } from "./wordmark.js";
import "./cards.css";
import "./marks.css";
import "./footer.css";

/**
 * The foot of every page, the index of the ledger. On the left, the line the page ends on with its key
 * phrase underlined by hand, two plain sentences and the main button. On the right, the ledger's index:
 * every sheet of the first page as a row (its colour, its name, a dotted leader and its tab number),
 * and beside it the app's own pages in the same style, then the network record. Under a hairline, the
 * colophon in one line of small mono; at the very end the name as the stamp it is on the header,
 * pressed in as the end of the page arrives.
 *
 * Two versions of it are live while the choice is made, `ink` (the hero's dark slip grown to the full
 * width) and `paper` (the ledger's last sheet): one is the address as it is, the other is any address
 * with `?footer=paper`. The choice is read once, here, and the loser and this switch go in the next round.
 */
type Version = "ink" | "paper";
const VERSION: Version =
  new URLSearchParams(window.location.search).get("footer") === "paper" ? "paper" : "ink";

/** The one line the page's copyright gives: exactly as the LICENSE file does. */
const COPYRIGHT = "Copyright (c) 2026 Taylan Bal and S. Berke Turgut";

function Arrow({ out }: { readonly out?: boolean }) {
  return (
    <svg
      className={out ? "ix-out" : "ix-go"}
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

/** The dotted leader of an index row, and its square. */
function Square({ tone }: { readonly tone?: string }) {
  return <i className="ix-sq" data-tone={tone} aria-hidden="true" />;
}

/** A page row: inside the app a `Link`, and a plain link with the outward mark when it goes to the hosted site. */
function PageRow({
  href,
  hosted = false,
  id,
  children,
}: {
  readonly href: string;
  readonly hosted?: boolean;
  readonly id: string;
  readonly children: ReactNode;
}) {
  const inner = (
    <>
      <Square />
      <span className="ix-name">{children}</span>
      <span className="ix-dots" aria-hidden="true" />
      <Arrow out={hosted} />
    </>
  );
  return (
    <li>
      {hosted ? (
        <a className="ix-row" href={href} data-testid={`page-${id}`}>
          {inner}
        </a>
      ) : (
        <Link className="ix-row" href={href} data-testid={`page-${id}`}>
          {inner}
        </Link>
      )}
    </li>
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
    <footer className="ft" data-version={VERSION} data-testid="site-footer">
      {VERSION === "paper" ? (
        <p className="ft-tab" aria-hidden="true">
          <span>Index</span>
        </p>
      ) : (
        <svg className="ft-perf" aria-hidden="true" focusable="false">
          <defs>
            <pattern id="ft-perf" width="34" height="8" patternUnits="userSpaceOnUse">
              <circle cx="17" cy="0" r="6" />
            </pattern>
          </defs>
          <rect width="100%" height="8" fill="url(#ft-perf)" />
        </svg>
      )}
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
            <Link
              className="ft-cta"
              data-press="solid"
              href="/create"
              data-testid="footer-make"
              onClick={() => guide.start("own")}
            >
              Make your own treasury
              <Arrow />
            </Link>
          </div>

          <div className="ft-right">
            <nav aria-labelledby="ft-sheets" data-testid="ledger-index">
              <p className="ft-label" id="ft-sheets">
                The sheets
              </p>
              <ul className="ix">
                {sheets.map((s) => (
                  <li key={s.id}>
                    <SectionLink className="ix-row" id={s.id} data-testid={`ledger-${s.id}`}>
                      <Square tone={s.tone} />
                      <span className="ix-name">{s.name}</span>
                      <span className="ix-dots" aria-hidden="true" />
                      <span className="ix-n">{s.n}</span>
                    </SectionLink>
                  </li>
                ))}
              </ul>
            </nav>

            <div className="ft-side">
              <nav aria-labelledby="ft-pages" data-testid="more-pages">
                <p className="ft-label" id="ft-pages">
                  The pages
                </p>
                <ul className="ix">
                  {example && (
                    <PageRow href={example.href} hosted={example.hosted} id="example">
                      The example treasury
                    </PageRow>
                  )}
                  {watch && (
                    <PageRow href={watch.href} hosted={watch.hosted} id="catch-a-lie">
                      Watch your device catch a lie
                    </PageRow>
                  )}
                  <PageRow href="/verify" id="verify">
                    Verify a file
                  </PageRow>
                  <PageRow href="/tokens" id="tokens">
                    Open a private treasury
                  </PageRow>
                  <PageRow href="/passkey" id="passkey">
                    Add a passkey
                  </PageRow>
                  <PageRow href="/inspect" id="inspect">
                    Look up a real account
                  </PageRow>
                  <PageRow href="/create/resume" id="resume">
                    Finish a treasury you started
                  </PageRow>
                  {LAB_ENABLED && (
                    <>
                      <PageRow href="/lab/passkeys" id="lab-passkeys">
                        Lab: passkeys
                      </PageRow>
                      <PageRow href="/lab/wallet" id="lab-wallet">
                        Lab: wallet
                      </PageRow>
                    </>
                  )}
                </ul>
              </nav>

              <div
                className={VERSION === "paper" ? "ft-record pcard" : "ft-record"}
                data-testid="network"
              >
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
                        {net.pool.split(/(?<=[.-])/).map((part, i) => (
                          // The address breaks after its dots and dashes, not in the middle of a word.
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
