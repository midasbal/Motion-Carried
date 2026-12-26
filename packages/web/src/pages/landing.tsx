import { useState } from "react";
import { REFERENCE_PACKS, type ReferencePack, referenceLink } from "../data/reference.js";
import { Link } from "../router.js";
import type { PageProps } from "./props.js";
import { VerifyPage, type VerifyRequest } from "./verify.js";

/** The sentence under the name: what the product is, in the sponsor's terms. */
export const WHAT_IT_IS =
  "Teams run OpenZeppelin smart accounts with passkeys, spending limits and policies, and every signer approves exactly what the chain will do, recomputed on their own device instead of taken from our server's word.";

async function packText(file: string): Promise<string> {
  const answer = await fetch(file);
  if (!answer.ok) throw new Error(`The pack could not be loaded (${answer.status}).`);
  return answer.text();
}

/**
 * The front page: what the product is, the two ways in, the pack links, and below them the verify
 * box, which takes a proposal id, a transaction, an address, a file or a pack.
 */
export function LandingPage(props: PageProps) {
  const [request, setRequest] = useState<VerifyRequest>();
  const [problem, setProblem] = useState("");
  const reference = referenceLink(window.location.origin);

  async function checkPack(which: ReferencePack): Promise<void> {
    setProblem("");
    try {
      const text = await packText(REFERENCE_PACKS[which].file);
      setRequest((before) => ({ id: (before?.id ?? 0) + 1, text }));
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  }

  const above = (
    <section data-testid="landing">
      <h1>Motion Carried</h1>
      <p data-testid="tagline">
        <strong>Approve what you can read.</strong>
      </p>
      <p data-testid="what-it-is">{WHAT_IT_IS}</p>
      <p>
        {reference && (
          <a href={reference.href} data-testid="open-reference">
            {reference.label}
          </a>
        )}
        {reference && " "}
        <Link href="/create" data-testid="make-your-own">
          Make your own
        </Link>{" "}
        <Link href="/create/resume" data-testid="finish-creation">
          Finish a creation
        </Link>
      </p>
      {reference === undefined ? null : (
        <ul data-testid="reference-packs">
          {(["honest", "changed"] as const).map((which) => (
            <li key={which}>
              {REFERENCE_PACKS[which].line}:{" "}
              <button
                type="button"
                data-testid={`check-pack-${which}`}
                onClick={() => void checkPack(which)}
              >
                Check it here
              </button>{" "}
              <a href={REFERENCE_PACKS[which].file} download>
                Download it
              </a>
            </li>
          ))}
        </ul>
      )}
      {problem && <p role="alert">{problem}</p>}
    </section>
  );

  return <VerifyPage {...props} above={above} {...(request ? { request } : {})} />;
}
