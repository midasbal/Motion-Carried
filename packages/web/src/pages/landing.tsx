import { lazy, Suspense, useEffect, useState } from "react";
import { browserListStore, unfinishedCreation } from "../data/creation-record.js";
import { type CardOutcome, cardReadsOf, readReferenceCard } from "../data/first-minute.js";
import { referenceLink, watchRefusalLink } from "../data/reference.js";
import { useScrollToHash } from "../design/anchor.js";
import { CardView } from "../design/card/card.js";
import { HandArrow } from "../design/hero/hand.js";
import { Hero } from "../design/hero/hero.js";
import { ButtonLink, TextLink } from "../design/kit/index.js";
import { GuideContinue, GuideCostNote, useGuide } from "./guide.js";
import type { PageProps } from "./props.js";

/** The sections under the film are their own chunk, fetched after the first paint. */
const sectionsChunk = () => import("../design/sections/sections.js");
const SectionsBefore = lazy(() => sectionsChunk().then((m) => ({ default: m.SectionsBefore })));
const SectionsAfter = lazy(() => sectionsChunk().then((m) => ({ default: m.SectionsAfter })));

/** The sentence under the name: what the product is, in plain words that still name the sponsor's account. */
export const WHAT_IT_IS =
  "A shared treasury for Stellar teams, on OpenZeppelin smart accounts with passkeys and spending limits. Each signer's own device checks a payout before they approve it.";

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
        text: "This copy of the app has no pool configured, so the example payout cannot be read here and nothing was recomputed. Open it on the hosted site to watch it recomputed.",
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
          <ButtonLink
            hosted
            size="l"
            href={watch.href}
            className="hero-cta"
            data-testid="watch-refusal"
          >
            <strong>{watch.label}</strong>
          </ButtonLink>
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
          <TextLink href={reference.href} hosted={reference.hosted} data-testid="open-reference">
            {reference.label}
          </TextLink>
        )}
        <TextLink href="/create" data-testid="make-your-own" onClick={() => guide.start("own")}>
          Make your own treasury
        </TextLink>
        {unfinished && (
          <TextLink href="/create/resume" data-testid="finish-creation">
            Continue your creation
          </TextLink>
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
 * quieter ways in, and the sections below it. Checking a file has a page of its own (`/verify`); the
 * last sections show its four sample packs and open it.
 */
export function LandingPage(props: PageProps) {
  const unfinished = unfinishedCreation(browserListStore(), props.app.network.name) !== undefined;
  // A link to a section (`/#questions`, from the header or the foot) scrolls there once it has loaded.
  useScrollToHash();

  const hero = (
    <Hero
      what={WHAT_IT_IS}
      card={<RecomputeCard app={props.app} />}
      liveHref={watchRefusalLink(window.location.origin)?.href}
      actions={<MainAction />}
      more={<MoreSteps unfinished={unfinished} />}
    />
  );

  // The page's one main landmark. It loads nothing itself, so it is idle from the start.
  return (
    <main className="lp-main" data-state="idle">
      {hero}
      <div className="ledger">
        <Suspense fallback={<div className="lp-hold" aria-hidden="true" />}>
          <SectionsBefore />
        </Suspense>
        <Suspense fallback={null}>
          <SectionsAfter />
        </Suspense>
      </div>
    </main>
  );
}
