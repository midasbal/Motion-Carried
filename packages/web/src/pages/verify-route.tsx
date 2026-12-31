import { useEffect, useRef, useState } from "react";
import {
  packFromSearch,
  packVerifyPath,
  REFERENCE_PACK_NAMES,
  REFERENCE_PACKS,
  REFERENCE_PAYOUT_PROPOSAL,
} from "../data/reference.js";
import { Link, useSearch } from "../router.js";
import type { PageProps } from "./props.js";
import { endedText, VerifyPage, type VerifyRequest } from "./verify.js";

/**
 * The page of its own for checking something: a composed form, and four sample packs, each opened
 * here by name (`/verify?pack=honest`) and checked at once through the same path a pasted file takes.
 * Only the four committed packs can be named; the address never carries a file or a URL.
 */
export function VerifyRoute(props: PageProps) {
  const search = useSearch();
  const which = packFromSearch(search);
  const [request, setRequest] = useState<VerifyRequest>();
  const [verdict, setVerdict] = useState("");
  const asked = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (which === undefined || asked.current === `${which}${search}`) return;
    asked.current = `${which}${search}`;
    let live = true;
    setVerdict("Checking this pack against the chain...");
    void fetch(REFERENCE_PACKS[which].file)
      .then((answer) => {
        if (!answer.ok) throw new Error(`The pack could not be loaded (${answer.status}).`);
        return answer.text();
      })
      .then((text) => {
        if (!live) return;
        setRequest((before) => ({
          id: (before?.id ?? 0) + 1,
          text,
          settled: (outcome) => setVerdict(endedText(outcome)),
        }));
      })
      .catch((e: unknown) => {
        const why = e instanceof Error ? e.message : String(e);
        if (live) setVerdict(`The check could not be made: ${why}`);
      });
    return () => {
      live = false;
    };
  }, [which, search]);

  return (
    <VerifyPage
      {...props}
      heading="Check a file yourself"
      suggest={{ label: "Use the reference payout's id", value: REFERENCE_PAYOUT_PROPOSAL }}
      {...(request ? { request } : {})}
      afterResult={
        <section className="vs" data-testid="verify-samples" aria-labelledby="vs-title">
          <h2 id="vs-title" className="vs-title">
            Or try a sample pack
          </h2>
          {which !== undefined && (
            <p className="vs-verdict" role="status" data-testid="verify-sample-verdict">
              {REFERENCE_PACKS[which].line}: {verdict}
            </p>
          )}
          <ul className="vs-list">
            {REFERENCE_PACK_NAMES.map((name) => (
              <li
                className="vs-card"
                key={name}
                data-kind={name.endsWith("changed") ? "changed" : "honest"}
                aria-current={name === which ? "true" : undefined}
              >
                <span className="pk-line">{REFERENCE_PACKS[name].line}</span>
                <span className="pk-says">{REFERENCE_PACKS[name].says}</span>
                <span className="pk-actions">
                  <Link className="vs-check" href={packVerifyPath(name)}>
                    Check it here
                  </Link>
                  <a className="pk-download" href={REFERENCE_PACKS[name].file} download>
                    Download it
                  </a>
                </span>
              </li>
            ))}
          </ul>
        </section>
      }
    />
  );
}
