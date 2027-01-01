import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { browserListStore } from "../data/creation-record.js";
import type { AppEnv } from "../data/env.js";
import {
  announceGuide,
  type Derived,
  derivedNow,
  deriveGuideStep,
  endSentence,
  GUIDE_COST_LINE,
  GUIDE_EVENT,
  type GuideRecord,
  guideReadsOf,
  leaveGuide,
  loadGuideEnd,
  nextOf,
  type PageStep,
  PREVIEW_GOVERN,
  PREVIEW_ORDER,
  pageStepOf,
  readGuide,
  readGuideFacts,
  resumeGuide,
  STEP_COUNT,
  STEP_NAMES,
  type Step,
  sayOf,
  startGuide,
  stepHref,
} from "../data/guide.js";
import { short } from "../data/text.js";
import { Arrow, Button, ButtonLink } from "../design/kit/button.js";
import { Disclosure } from "../design/kit/disclosure.js";
import { Notice } from "../design/kit/notice.js";
import { Link, usePath, useSearch } from "../router.js";
import { useAsync } from "./use-async.js";
import "../design/guide-bar.css";

/** What every page can ask the guide: its record, the step the facts give, and how to start, resume or leave it. */
export interface GuideState {
  readonly record: GuideRecord | undefined;
  /** The own route's true step, from the chain and the pool; undefined until read or when there is nothing to read. */
  readonly derived: Derived | undefined;
  readonly reading: boolean;
  readonly start: (mode: "own" | "twin") => void;
  readonly resume: () => void;
  readonly leave: () => void;
  readonly refresh: () => void;
}

const NONE: GuideState = {
  record: undefined,
  derived: undefined,
  reading: false,
  start: () => undefined,
  resume: () => undefined,
  leave: () => undefined,
  refresh: () => undefined,
};

const GuideContext = createContext<GuideState>(NONE);

/** The guide as the page sees it. A page outside the provider sees no guide. */
export const useGuide = (): GuideState => useContext(GuideContext);

/**
 * Holds the guide's record and, only while it is needed, the step the chain and the pool give. Reads
 * nothing for a visitor who is not on the route: the record is read from storage and that is all.
 */
export function GuideProvider({ app, children }: { app: AppEnv | undefined; children: ReactNode }) {
  const path = usePath();
  const network = app?.network.name ?? "";
  const store = useMemo(() => browserListStore(), []);
  const [record, setRecord] = useState<GuideRecord | undefined>(() =>
    app ? readGuide(store, network) : undefined,
  );
  // What was read, and for which announcement of a change (`tick`). A read made before the latest
  // change describes the world before it (the creation not yet finished, the payout not yet posted),
  // so the bar never shows it as the present: until the new read lands it says it is reading.
  const [read, setRead] = useState<{ generation: number; value: Derived } | undefined>();
  const [reading, setReading] = useState(false);
  const [tick, setTick] = useState(0);
  const derived = derivedNow(read, tick);

  const sync = useCallback(() => {
    if (!app) return;
    setRecord(readGuide(store, network));
    setTick((t) => t + 1);
  }, [app, store, network]);

  useEffect(() => {
    window.addEventListener(GUIDE_EVENT, sync);
    return () => window.removeEventListener(GUIDE_EVENT, sync);
  }, [sync]);

  // The facts are read when the route is on and the record names a treasury, and on the first page
  // (which offers to continue). A change of page or an announced change reads them again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the read is named by the record's treasury, the page and the tick.
  useEffect(() => {
    const wanted =
      app !== undefined &&
      record?.mode === "own" &&
      record.treasury !== undefined &&
      (record.active || path === "/");
    if (!wanted || !app) {
      setRead(undefined);
      setReading(false);
      return;
    }
    let live = true;
    const generation = tick;
    setReading(true);
    void readGuideFacts(guideReadsOf(app), record).then((facts) => {
      if (!live) return;
      setRead({ generation, value: deriveGuideStep(record, facts) });
      setReading(false);
    });
    return () => {
      live = false;
    };
  }, [record?.treasury, record?.proposal, record?.mode, record?.active, path, tick]);

  const state = useMemo<GuideState>(
    () => ({
      record,
      derived,
      reading,
      start(mode) {
        if (!app) return;
        setRecord(startGuide(store, network, mode, app.now()));
        announceGuide();
      },
      resume() {
        if (!app) return;
        setRecord(resumeGuide(store, network, app.now()));
        announceGuide();
      },
      leave() {
        if (!app) return;
        setRecord(leaveGuide(store, network, app.now()));
        setRead(undefined);
        announceGuide();
      },
      refresh: () => setTick((t) => t + 1),
    }),
    [app, store, network, record, derived, reading],
  );
  return <GuideContext.Provider value={state}>{children}</GuideContext.Provider>;
}

/** The test id of each of the bar's links, by what it leads to. */
const NEXT_ID = {
  next: "guide-next",
  "twin-next": "guide-twin-next",
  "preview-govern": "guide-preview-govern",
  "preview-order": "guide-preview-order",
} as const;

/** The seven steps as a row of small index squares: done in ink, the current one in the accent, steps the read-only walk does not run dotted. */
function Progress({ at, mode }: { readonly at: Step | undefined; readonly mode: "own" | "twin" }) {
  const steps: Step[] = [1, 2, 3, 4, 5, 6, 7];
  return (
    <ol className="gb-prog" aria-hidden="true">
      {steps.map((n) => {
        const skipped = mode === "twin" && n >= 3 && n <= 6;
        const state =
          at === undefined
            ? "todo"
            : n === at
              ? "now"
              : skipped
                ? "skip"
                : n < at
                  ? "done"
                  : "todo";
        return <li key={n} data-state={state} />;
      })}
    </ol>
  );
}

/**
 * The guide bar, docked under the header while a guide is on: the step and its name with a small
 * mark of the seven steps, one plain sentence, one next action and a quiet way to leave. The next
 * action is worked out in one place (`nextOf`), so there is always exactly one. It holds no button
 * that posts anything: the suggested values are buttons on the pages themselves, and each page's own
 * buttons name their cost.
 *
 * The bar is fixed under the header and keeps its place in the page with a slot of its own height,
 * so the page below never moves when it slims: scrolled down (the header's card showing) it keeps
 * only its first line, and while the foot is in view it steps aside with the header.
 */
export function GuideBar() {
  const guide = useGuide();
  const path = usePath();
  // The query comes through the router too: a move that changes only `?step=` must redraw the bar.
  const search = useSearch();
  const bar = useRef<HTMLElement>(null);
  const say = useRef<HTMLDivElement>(null);
  const record = guide.record;
  const on = record?.active === true;

  // The bar's heights, for the page: `--guide-h` (the whole bar: its slot, and the film's first
  // screen) and `--guide-dock` (its first line: what it covers once the page is scrolled).
  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = bar.current;
    const row = say.current;
    if (!on || !el || !row) return;
    // The second line may be folded away: its content's own height is what it takes when open.
    const measure = (): void => {
      const full = el.offsetHeight - row.offsetHeight + row.scrollHeight;
      root.style.setProperty("--guide-h", `${full}px`);
      root.style.setProperty("--guide-dock", `${full - row.scrollHeight}px`);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => {
      watch.disconnect();
      root.style.removeProperty("--guide-h");
      root.style.removeProperty("--guide-dock");
    };
  }, [on]);

  if (!record?.active) return null;
  // With no treasury made yet nothing needs reading: the step is the third.
  const truth = guide.derived?.step ?? (record.treasury === undefined ? 3 : undefined);
  const page: PageStep = pageStepOf(record.mode, path, search, truth);
  const proposal = guide.derived?.step ? guide.derived.proposal : undefined;
  const next = nextOf({ mode: record.mode, page, path, truth, record, proposal });
  const twin = record.mode === "twin";

  const label =
    page.kind === "step"
      ? { lead: `Step ${page.step} of ${STEP_COUNT}`, name: STEP_NAMES[page.step] }
      : page.kind === "preview"
        ? { lead: "Preview", name: page.what }
        : { lead: twin ? "Read-only walk" : "Guided walk", name: "Where you are" };
  const at = page.kind === "step" ? page.step : page.kind === "preview" ? 7 : truth;
  const reading = !twin && record.treasury !== undefined && guide.reading && !guide.derived;

  const action =
    next.kind === "go" ? (
      <ButtonLink href={next.href} size="s" data-testid={NEXT_ID[next.role]}>
        {next.label}
        <Arrow />
      </ButtonLink>
    ) : next.kind === "finish" ? (
      <Button size="s" data-testid="guide-finish" onClick={guide.leave}>
        {next.label}
      </Button>
    ) : next.kind === "wait" ? (
      reading ? null : (
        <Button size="s" data-testid="guide-again" onClick={guide.refresh}>
          {next.label}
        </Button>
      )
    ) : (
      <p className="gb-here" data-testid="guide-next">
        <span className="gb-here-lead">On this page</span>
        <span className="sr-only">: </span>
        {next.text}
      </p>
    );

  return (
    <>
      <div className="gb-slot" aria-hidden="true" />
      <section
        className="gb"
        ref={bar}
        data-testid="guide-bar"
        data-mode={record.mode}
        aria-label={twin ? "Guided walk, read only" : "Guided walk"}
      >
        <div className="gb-in">
          <div className="gb-top">
            <p className="gb-step" data-testid="guide-step">
              <span className="gb-n">{label.lead}</span>
              <span className="sr-only">: </span>
              <span className="gb-name">{label.name}</span>
            </p>
            <Progress at={at} mode={record.mode} />
            {action !== null && <div className="gb-act">{action}</div>}
            <button
              type="button"
              className="gb-leave"
              data-testid="guide-leave"
              onClick={guide.leave}
            >
              Leave the guide
            </button>
          </div>
          <div className="gb-say">
            <div className="gb-say-in" ref={say}>
              <p className="gb-sentence" data-testid="guide-honest">
                {sayOf(record.mode, page, path)}
              </p>
              {!twin && record.treasury !== undefined && guide.derived?.step !== undefined && (
                <Disclosure summary="How we know" className="gb-why">
                  <p data-testid="guide-because">{guide.derived.because}</p>
                </Disclosure>
              )}
            </div>
          </div>
          {!twin && guide.derived?.stale && (
            <Notice tone="warning" className="gb-notice">
              {guide.derived.stale}
            </Notice>
          )}
          {reading && (
            <Notice busy className="gb-notice" testId="guide-reading">
              Reading the chain and the pool to find your step.
            </Notice>
          )}
          {!twin &&
            record.treasury !== undefined &&
            !guide.reading &&
            guide.derived?.step === undefined &&
            guide.derived && (
              <Notice tone="warning" className="gb-notice">
                {guide.derived.because}
              </Notice>
            )}
        </div>
      </section>
    </>
  );
}

/** The line on the first page that offers to carry on a route that was begun: only when the chain shows where it stands. */
export function GuideContinue() {
  const guide = useGuide();
  const record = guide.record;
  if (record?.mode !== "own" || record.treasury === undefined) return null;
  const named = short(record.treasury);
  if (guide.reading && !guide.derived) {
    return (
      <p data-testid="guide-continue-reading">
        Reading the chain for your guided treasury {named}...
      </p>
    );
  }
  const derived = guide.derived;
  if (!derived) return null;
  if (derived.step === undefined) {
    return (
      <p data-testid="guide-continue-unread">
        Your guided treasury {named}...: {derived.because}
      </p>
    );
  }
  if (derived.stale) return <p data-testid="guide-continue-stale">{derived.stale}</p>;
  const step = derived.step;
  return (
    <p>
      <Link
        href={stepHref(step, record, derived.proposal)}
        data-testid="guide-continue"
        onClick={() => guide.resume()}
      >
        Continue: step {step} of {STEP_COUNT} on {named}...
      </Link>
    </p>
  );
}

/** What the first page says where "Make your own" starts the route. */
export function GuideCostNote() {
  return (
    <small data-testid="guide-cost">A guided walk through the real pages: {GUIDE_COST_LINE}</small>
  );
}

/**
 * The end of the route, on the treasury page: what was done, in words that are true, each
 * transaction as a link, and the previews. The clause that the books prove it is said only when the
 * books on this page proved.
 */
export function GuideEnd({
  app,
  treasury,
  booksProved,
}: {
  app: AppEnv;
  treasury: string;
  booksProved: boolean;
}) {
  const guide = useGuide();
  const record = guide.record;
  const proposal = guide.derived?.step === 7 ? guide.derived.proposal : undefined;
  const wanted =
    record?.active === true &&
    record.mode === "own" &&
    record.treasury === treasury &&
    proposal !== undefined;
  const load = useAsync(`guide-end:${treasury}:${proposal ?? ""}`, async () =>
    wanted && record && proposal ? loadGuideEnd(app, record, proposal) : undefined,
  );
  if (!wanted) return null;
  return (
    <div data-testid="guide-end" data-state={load.phase}>
      {load.phase === "loading" && <p>Reading what you did from the pool...</p>}
      {load.phase === "error" && <p role="alert">{load.error}</p>}
      {load.phase === "ready" && load.value && (
        <>
          <p data-testid="guide-end-sentence">{endSentence(load.value, treasury, booksProved)}</p>
          <ul data-testid="guide-end-transactions">
            {load.value.transactions.map((t) => (
              <li key={t.href}>
                {t.what}:{" "}
                <a href={t.href} target="_blank" rel="noreferrer noopener">
                  {t.href.split("/").pop()?.slice(0, 12)}
                </a>
              </li>
            ))}
          </ul>
          <p>
            <Link href="/verify?step=7" data-testid="guide-verify">
              Verify the payout's id
            </Link>{" "}
            <Link href={`/govern/${treasury}`} data-testid="guide-preview-govern">
              {PREVIEW_GOVERN}
            </Link>{" "}
            <Link href={`/treasury/${treasury}?step=orders`} data-testid="guide-preview-order">
              {PREVIEW_ORDER}
            </Link>{" "}
            (nothing is posted by either)
          </p>
        </>
      )}
    </div>
  );
}
