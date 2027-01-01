import { useEffect, useRef, useState } from "react";
import { smartPairCheckable } from "../data/first-minute.js";
import { explorerTx } from "../data/links.js";
import {
  CLASSIC_REFERENCE_TRANSACTIONS,
  CLASSIC_REFERENCE_TREASURY,
  REFERENCE_PACKS,
  type ReferencePack,
  referenceLink,
  SMART_PACKS_SHELF_LIFE,
} from "../data/reference.js";
import { Button, Stamp, TextLink } from "../design/kit/index.js";
import type { PageProps } from "./props.js";
import { endedText, type VerifyRequest } from "./verify.js";
import "../design/cards.css";
import "../design/packs.css";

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

/** The pack checks of the Verify page: the request the form checks, and the line beside the pack. */
export interface PackChecks {
  readonly request: VerifyRequest | undefined;
  readonly problem: string;
  readonly status: PackStatus | undefined;
  /** Whether the smart pair's chain checks can still be made; undefined until the RPC has said. */
  readonly smartCheckable: boolean | undefined;
  readonly check: (which: ReferencePack) => Promise<void>;
}

/**
 * Checking one of the four committed packs: the file is fetched and handed to the form as if it had
 * been chosen, so the pack is verified by the same code as any file, and the verdict stays beside the
 * pack while the whole result is brought into view.
 */
export function usePackChecks(app: PageProps["app"]): PackChecks {
  const [request, setRequest] = useState<VerifyRequest>();
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState<PackStatus>();
  const [smartCheckable, setSmartCheckable] = useState<boolean | undefined>();
  /** A check is under way: a second press while it is does nothing, so one pack is never checked twice at once. */
  const running = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once per page, after the first paint.
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void smartPairCheckable(app.readers.rpc).then((ok) => {
        if (live) setSmartCheckable(ok);
      });
    }, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);

  async function check(which: ReferencePack): Promise<void> {
    if (running.current) return;
    running.current = true;
    setProblem("");
    // At once, before the file is fetched: the person sees that the press was taken.
    setStatus({ which, checking: true, text: "Checking this pack against the chain..." });
    const end = (text: string): void => {
      running.current = false;
      setStatus({ which, checking: false, text });
      // The verdict stays beside the pack; the whole result is brought into view too, verdict first.
      setTimeout(() => {
        document
          .querySelector('[data-testid="recognised"]')
          ?.scrollIntoView({ block: "start", behavior: "auto" });
      }, 50);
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

  return { request, problem, status, smartCheckable, check };
}

function PackList(props: { keys: readonly ReferencePack[]; testid: string; checks: PackChecks }) {
  const { status, check } = props.checks;
  const busy = status?.checking === true;
  return (
    <ul className="pk-grid" data-testid={props.testid}>
      {props.keys.map((which) => (
        <li
          key={which}
          className="pcard pk-card"
          data-kind={which.endsWith("changed") ? "changed" : "honest"}
          aria-current={status?.which === which ? "true" : undefined}
        >
          <Stamp className="pk-stamp" hidden>
            {which.endsWith("changed") ? "changed" : "honest"}
          </Stamp>
          <span className="pk-line">{REFERENCE_PACKS[which].line}</span>
          <span className="pk-says">{REFERENCE_PACKS[which].says}</span>
          <span className="pk-actions">
            <Button
              press="line"
              size="s"
              className="pk-check"
              data-testid={`check-pack-${which}`}
              aria-busy={busy && status?.which === which}
              disabled={busy}
              onClick={() => void check(which)}
            >
              Check it here
            </Button>
            <TextLink
              hosted
              small
              className="pk-download"
              href={REFERENCE_PACKS[which].file}
              download
            >
              Download
            </TextLink>
          </span>
          {status?.which === which && (
            <span
              className="pk-status"
              data-testid={`pack-status-${which}`}
              data-checking={status.checking}
              role="status"
            >
              {status.text}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * The sample packs on the Verify page, under the result: the classic pair, which can be tried at any
 * time, and the smart pair (a disclosure of its own once the public RPC no longer reaches back to the
 * treasury's creation), then the reference treasury's transactions.
 */
export function PacksBlock({ checks }: { checks: PackChecks }) {
  const reference = referenceLink(window.location.origin);
  const [recordOpen, setRecordOpen] = useState(false);
  const smartNow = checks.status?.which.startsWith("smart") === true;
  if (reference === undefined) return null;
  return (
    <section className="vs" aria-labelledby="vs-title">
      <h2 id="vs-title" className="vs-title">
        Or try a sample pack
      </h2>
      <p data-testid="reference-packs-lead">
        Try it on a real one: a classic multisig treasury on the test network, 2 of 3, three
        payouts, each approved by two signers, its keys discarded ({CLASSIC_REFERENCE_TREASURY}).
        Its audit pack is checked against Horizon, which keeps the whole history, so these two files
        can be tried at any time.
      </p>
      <PackList keys={["honest", "changed"]} testid="reference-packs" checks={checks} />
      {checks.smartCheckable === true ? (
        <PackList
          keys={["smart-honest", "smart-changed"]}
          testid="reference-packs-smart"
          checks={checks}
        />
      ) : (
        <details
          data-testid="reference-packs-record"
          open={recordOpen || smartNow}
          onToggle={(e) => setRecordOpen(e.currentTarget.open)}
        >
          <summary>Kept as a record</summary>
          <p data-testid="reference-packs-smart-lead">{SMART_PACKS_SHELF_LIFE}</p>
          <PackList
            keys={["smart-honest", "smart-changed"]}
            testid="reference-packs-smart"
            checks={checks}
          />
        </details>
      )}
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
      {checks.problem && <p role="alert">{checks.problem}</p>}
    </section>
  );
}
