import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { browserListStore, unfinishedCreation } from "../data/creation-record.js";
import {
  type CardOutcome,
  cardReadsOf,
  readReferenceCard,
  smartPairCheckable,
} from "../data/first-minute.js";
import { explorerTx } from "../data/links.js";
import {
  CLASSIC_REFERENCE_TRANSACTIONS,
  CLASSIC_REFERENCE_TREASURY,
  REFERENCE_PACKS,
  REFERENCE_PAYOUT_PROPOSAL,
  type ReferencePack,
  referenceLink,
  SMART_PACKS_SHELF_LIFE,
  watchRefusalLink,
} from "../data/reference.js";
import { CardView } from "../design/card/card.js";
import { HandArrow } from "../design/hero/hand.js";
import { Hero } from "../design/hero/hero.js";
import { Key, Note } from "../design/marks.js";
import { Sheet } from "../design/sheet.js";
import { Link } from "../router.js";
import { GuideContinue, GuideCostNote, useGuide } from "./guide.js";
import type { PageProps } from "./props.js";
import { endedText, VerifyPage, type VerifyRequest } from "./verify.js";

/** The sections under the film are their own chunk, fetched after the first paint. */
const sectionsChunk = () => import("../design/sections/sections.js");
const SectionsBefore = lazy(() => sectionsChunk().then((m) => ({ default: m.SectionsBefore })));
const SectionsAfter = lazy(() => sectionsChunk().then((m) => ({ default: m.SectionsAfter })));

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
      {props.keys.map((which, i) => (
        <li
          key={which}
          className="pcard"
          data-kind={which.endsWith("changed") ? "changed" : "honest"}
          data-rise={2 + i}
        >
          <span className="pk-line">{REFERENCE_PACKS[which].line}</span>
          <span className="pk-says">{REFERENCE_PACKS[which].says}</span>
          <span className="pk-actions">
            <button
              type="button"
              className="pk-check"
              data-testid={`check-pack-${which}`}
              aria-busy={busy && props.status?.which === which}
              disabled={busy}
              onClick={() => void props.check(which)}
            >
              Check it here
            </button>
            <a className="pk-download" href={REFERENCE_PACKS[which].file} download>
              Download it
            </a>
          </span>
          {props.status?.which === which && (
            <span
              className="pk-status"
              data-testid={`pack-status-${which}`}
              data-checking={props.status.checking}
              role="status"
            >
              {props.status.text}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * The card under the name: the reference payout read from the pool and recomputed on this device,
 * after the page has been drawn. It says whose bytes it used and whether the chain was asked, and
 * only the `done` state is a success: a pool that did not answer, a chain that could not be read or
 * a check that disagreed each say so and nothing more. How it is set on the page is the card
 * design's (`design/card`); what it says is `data/first-minute.ts`'s.
 */
function RecomputeCard({ app }: { app: PageProps["app"] }) {
  const [card, setCard] = useState<CardOutcome | undefined>();
  const [round, setRound] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the card is read once per page and again when "Try again" is pressed (`round`).
  useEffect(() => {
    let live = true;
    setCard(undefined);
    if (app.poolUrl === undefined) {
      setCard({
        kind: "pool-lacks",
        text: "This copy of the app has no pool configured, so the reference payout cannot be read here and nothing was recomputed. Open it on the hosted site to watch it recomputed.",
      });
      return;
    }
    // After the first paint, so the text of the page never waits for it.
    const timer = setTimeout(() => {
      void readReferenceCard(cardReadsOf(app)).then((outcome) => {
        if (live) setCard(outcome);
      });
    }, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [round]);
  return <CardView card={card} onRetry={() => setRound(round + 1)} />;
}

/** The one main button: let the pool lie, with its line of explanation when it opens the hosted site. It stays on screen through the whole film. */
function MainAction() {
  const watch = watchRefusalLink(window.location.origin);
  return (
    <>
      {watch && (
        <p className="hero-primary">
          <a href={watch.href} className="hero-cta" data-testid="watch-refusal">
            <strong>{watch.label}</strong>
          </a>
          <span className="hand-note">
            <HandArrow />
            <span className="hand-note-text">no wallet needed</span>
          </span>
        </p>
      )}
      {watch?.explain && <p className="hero-explain">{watch.explain}</p>}
    </>
  );
}

/** The quieter ways in under the main button: the reference treasury, making your own, the cost note and the guide's way back. */
function MoreSteps({ unfinished }: { unfinished: boolean }) {
  const reference = referenceLink(window.location.origin);
  const guide = useGuide();
  return (
    <>
      <p className="hero-secondary">
        {reference && (
          <a href={reference.href} data-testid="open-reference">
            {reference.label}
          </a>
        )}
        <Link href="/create" data-testid="make-your-own" onClick={() => guide.start("own")}>
          Make your own
        </Link>
        {unfinished && (
          <Link href="/create/resume" data-testid="finish-creation">
            Continue your creation
          </Link>
        )}
      </p>
      <p className="hero-cost">
        <GuideCostNote />
      </p>
      <GuideContinue />
    </>
  );
}

/**
 * The front page: what the product is, the recompute card with the one main button under it, two
 * quieter ways in, and one place to check a file yourself (the reference packs and the verify box,
 * which takes a proposal id, a transaction, an address, a file or a pack).
 */
export function LandingPage(props: PageProps) {
  const [request, setRequest] = useState<VerifyRequest>();
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState<PackStatus>();
  /** Whether the smart pair's chain checks can still be made; undefined until the RPC has said. */
  const [smartCheckable, setSmartCheckable] = useState<boolean | undefined>();
  /** A check is under way: a second press while it is does nothing, so one pack is never checked twice at once. */
  const running = useRef(false);
  const guide = useGuide();
  const unfinished = unfinishedCreation(browserListStore(), props.app.network.name) !== undefined;
  const reference = referenceLink(window.location.origin);

  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once per page, after the first paint.
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void smartPairCheckable(props.app.readers.rpc).then((ok) => {
        if (live) setSmartCheckable(ok);
      });
    }, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);

  async function checkPack(which: ReferencePack): Promise<void> {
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

  const hero = (
    <Hero
      what={WHAT_IT_IS}
      card={<RecomputeCard app={props.app} />}
      liveHref={watchRefusalLink(window.location.origin)?.href}
      actions={<MainAction />}
      more={<MoreSteps unfinished={unfinished} />}
    />
  );

  const packs =
    reference === undefined ? null : (
      <>
        <p data-testid="reference-packs-lead">
          Try it on a real one: a classic multisig treasury on the test network, 2 of 3, three
          payouts, each approved by two signers, its keys discarded ({CLASSIC_REFERENCE_TREASURY}).
          Its audit pack is checked against Horizon, which keeps the whole history, so these two
          files can be tried at any time.
        </p>
        <PackList
          keys={["honest", "changed"]}
          testid="reference-packs"
          status={status}
          check={checkPack}
        />
        {smartCheckable === true ? (
          <PackList
            keys={["smart-honest", "smart-changed"]}
            testid="reference-packs-smart"
            status={status}
            check={checkPack}
          />
        ) : (
          <details data-testid="reference-packs-record">
            <summary>Kept as a record</summary>
            <p data-testid="reference-packs-smart-lead">{SMART_PACKS_SHELF_LIFE}</p>
            <PackList
              keys={["smart-honest", "smart-changed"]}
              testid="reference-packs-smart"
              status={status}
              check={checkPack}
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
        {problem && <p role="alert">{problem}</p>}
        <p className="pk-own">
          <Link className="pk-own-link" href="/verify">
            Open Verify on a page of its own
          </Link>
        </p>
      </>
    );

  return (
    <>
      {hero}
      <div className="ledger">
        <Suspense fallback={<div className="lp-hold" aria-hidden="true" />}>
          <SectionsBefore />
        </Suspense>
        <Sheet id="check-file" n="08" name="Verify" tone="red" labelledBy="verify-title">
          <VerifyPage
            {...props}
            above={null}
            heading={
              <span id="verify-title">
                Check a file <Key shape="overdraw">yourself</Key>
              </span>
            }
            beforeForm={packs}
            suggest={
              guide.record?.active &&
              guide.record.mode === "own" &&
              guide.record.proposal !== undefined
                ? { label: "Use your payout's id", value: guide.record.proposal }
                : { label: "Use the reference payout's id", value: REFERENCE_PAYOUT_PROPOSAL }
            }
            {...(request ? { request } : {})}
          />
          <Note aim="ul" className="verify-note">
            paste an id, a hash or a file
          </Note>
        </Sheet>
        <Suspense fallback={null}>
          <SectionsAfter />
        </Suspense>
      </div>
    </>
  );
}
