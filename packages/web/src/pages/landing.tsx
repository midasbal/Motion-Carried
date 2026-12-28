import { useRef, useState } from "react";
import { explorerTx } from "../data/links.js";
import {
  CLASSIC_REFERENCE_TRANSACTIONS,
  CLASSIC_REFERENCE_TREASURY,
  REFERENCE_PACKS,
  type ReferencePack,
  referenceLink,
  SMART_PACKS_SHELF_LIFE,
  watchRefusalLink,
} from "../data/reference.js";
import { Link } from "../router.js";
import type { PageProps } from "./props.js";
import { type VerifyOutcome, VerifyPage, type VerifyRequest } from "./verify.js";

/** The sentence under the name: what the product is, in the sponsor's terms. */
export const WHAT_IT_IS =
  "Teams run OpenZeppelin smart accounts with passkeys, spending limits and policies, and every signer approves exactly what the chain will do, recomputed on their own device instead of taken from our server's word.";

async function packText(file: string): Promise<string> {
  const answer = await fetch(file);
  if (!answer.ok) throw new Error(`The pack could not be loaded (${answer.status}).`);
  return answer.text();
}

/** What stands beside a pack that was pressed: that it is being checked, then how the check came out. */
interface PackStatus {
  readonly which: ReferencePack;
  readonly checking: boolean;
  readonly text: string;
}

function PackList(props: {
  keys: readonly ReferencePack[];
  testid: string;
  status: PackStatus | undefined;
  check: (which: ReferencePack) => Promise<void>;
}) {
  const busy = props.status?.checking === true;
  return (
    <ul data-testid={props.testid}>
      {props.keys.map((which) => (
        <li key={which}>
          {REFERENCE_PACKS[which].line}:{" "}
          <button
            type="button"
            data-testid={`check-pack-${which}`}
            aria-busy={busy && props.status?.which === which}
            disabled={busy}
            onClick={() => void props.check(which)}
          >
            Check it here
          </button>{" "}
          <a href={REFERENCE_PACKS[which].file} download>
            Download it
          </a>
          {props.status?.which === which && (
            <>
              {" "}
              <span
                data-testid={`pack-status-${which}`}
                data-checking={props.status.checking}
                role="status"
              >
                {props.status.text}
              </span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The sentence beside a pack when its check has ended. */
function endedText(outcome: VerifyOutcome): string {
  switch (outcome.kind) {
    case "audit":
      return `${outcome.text} The whole result is below.`;
    case "error":
      return `The check could not be made: ${outcome.text}`;
    case "replaced":
      return "Another check was started, so this one was dropped.";
    case "other":
      return "Checked. The result is below.";
  }
}

/**
 * The front page: what the product is, the two ways in, the pack links, and below them the verify
 * box, which takes a proposal id, a transaction, an address, a file or a pack.
 */
export function LandingPage(props: PageProps) {
  const [request, setRequest] = useState<VerifyRequest>();
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState<PackStatus>();
  /** A check is under way: a second press while it is does nothing, so one pack is never checked twice at once. */
  const running = useRef(false);
  const reference = referenceLink(window.location.origin);
  const watch = watchRefusalLink(window.location.origin);

  async function checkPack(which: ReferencePack): Promise<void> {
    if (running.current) return;
    running.current = true;
    setProblem("");
    // At once, before the file is fetched: the person sees that the press was taken.
    setStatus({ which, checking: true, text: "Checking this pack against the chain..." });
    const end = (text: string): void => {
      running.current = false;
      setStatus({ which, checking: false, text });
    };
    try {
      const text = await packText(REFERENCE_PACKS[which].file);
      setRequest((before) => ({
        id: (before?.id ?? 0) + 1,
        text,
        settled: (outcome) => end(endedText(outcome)),
      }));
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      setProblem(why);
      end(`The check could not be made: ${why}`);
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
        {watch && (
          <a href={watch.href} data-testid="watch-refusal">
            {watch.label}
          </a>
        )}
        {watch && " "}
        <Link href="/create" data-testid="make-your-own">
          Make your own
        </Link>{" "}
        <Link href="/create/resume" data-testid="finish-creation">
          Finish a creation
        </Link>
      </p>
      {reference === undefined ? null : (
        <>
          <p data-testid="reference-packs-lead">
            A classic multisig treasury on the test network, made with the command line: 2 of 3,
            three payouts, two of them funding new accounts, each approved by two signers, its keys
            discarded. {CLASSIC_REFERENCE_TREASURY}. Its audit pack is checked against Horizon,
            which keeps the whole history, so these two files can be tried at any time.
          </p>
          <PackList
            keys={["honest", "changed"]}
            testid="reference-packs"
            status={status}
            check={checkPack}
          />
          <details data-testid="reference-transactions">
            <summary>Its transactions</summary>
            <ul>
              {CLASSIC_REFERENCE_TRANSACTIONS.map((t) => (
                <li key={t.hash}>
                  {t.what}:{" "}
                  <a href={explorerTx("testnet", t.hash)} rel="noopener noreferrer">
                    {t.hash}
                  </a>
                </li>
              ))}
            </ul>
          </details>
          <p data-testid="reference-packs-smart-lead">{SMART_PACKS_SHELF_LIFE}</p>
          <PackList
            keys={["smart-honest", "smart-changed"]}
            testid="reference-packs-smart"
            status={status}
            check={checkPack}
          />
        </>
      )}
      {problem && <p role="alert">{problem}</p>}
    </section>
  );

  return <VerifyPage {...props} above={above} {...(request ? { request } : {})} />;
}
