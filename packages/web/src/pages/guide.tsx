import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { browserListStore } from "../data/creation-record.js";
import type { AppEnv } from "../data/env.js";
import {
  announceGuide,
  type Derived,
  deriveGuideStep,
  endSentence,
  GUIDE_COST_LINE,
  GUIDE_EVENT,
  type GuideRecord,
  guideReadsOf,
  leaveGuide,
  loadGuideEnd,
  type PageStep,
  PREVIEW_GOVERN,
  PREVIEW_ORDER,
  pageStepOf,
  readGuide,
  readGuideFacts,
  resumeGuide,
  STEP_COUNT,
  STEP_HONESTY,
  STEP_NAMES,
  type Step,
  startGuide,
  stepHref,
  TWIN_LINE,
} from "../data/guide.js";
import { REFERENCE_PAYOUT_PROPOSAL, REFERENCE_TREASURY } from "../data/reference.js";
import { short } from "../data/text.js";
import { Link, usePath } from "../router.js";
import { useAsync } from "./use-async.js";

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
  const [derived, setDerived] = useState<Derived | undefined>();
  const [reading, setReading] = useState(false);
  const [tick, setTick] = useState(0);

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
      setDerived(undefined);
      setReading(false);
      return;
    }
    let live = true;
    setReading(true);
    void readGuideFacts(guideReadsOf(app), record).then((facts) => {
      if (!live) return;
      setDerived(deriveGuideStep(record, facts));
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
        setDerived(undefined);
        announceGuide();
      },
      refresh: () => setTick((t) => t + 1),
    }),
    [app, store, network, record, derived, reading],
  );
  return <GuideContext.Provider value={state}>{children}</GuideContext.Provider>;
}

const stepLabel = (n: Step): string => `Step ${n} of ${STEP_COUNT}: ${STEP_NAMES[n]}`;

/** What to do on the page that does the true step, one sentence. */
const HERE: Readonly<Partial<Record<Step, string>>> = {
  3: "Make the three passkeys, check the plan, type its code and press Create.",
  4: "Press the faucet button below.",
  5: "Press the suggested payout, then check the list and post it.",
  6: "Approve with the next passkey this browser holds, then execute with the page's fee key.",
  7: "The books below prove the payout. Then verify the payout's id.",
};

/** Where each step is done, for the pointer: whether the person is already on that page. */
function onStepPage(
  step: Step,
  record: GuideRecord | undefined,
  path: string,
  id?: string,
): boolean {
  const t = record?.treasury;
  switch (step) {
    case 3:
      return path === "/create" || path.startsWith("/create/");
    case 4:
      return t !== undefined && path === `/treasury/${t}`;
    case 5:
      return t !== undefined && path === `/propose/${t}`;
    case 6:
      return id !== undefined && path === `/proposal/${id}`;
    case 7:
      return t !== undefined && path === `/treasury/${t}`;
    default:
      return false;
  }
}

/**
 * The step bar: "Step N of 7", what is real at this step, and the pointer to the true next step.
 * Shown only while a guide is on. It holds no button that posts anything: the suggested values are
 * buttons on the pages themselves, and each page's own buttons name their cost.
 */
export function GuideBar() {
  const guide = useGuide();
  const path = usePath();
  const record = guide.record;
  if (!record?.active) return null;
  const search = typeof window === "undefined" ? "" : window.location.search;
  // With no treasury made yet nothing needs reading: the step is the third.
  const truth = guide.derived?.step ?? (record.treasury === undefined ? 3 : undefined);
  const page: PageStep = pageStepOf(record.mode, path, search, truth);

  const leave = (
    <button type="button" data-testid="guide-leave" onClick={guide.leave}>
      Leave the guide
    </button>
  );

  if (record.mode === "twin") {
    return (
      <section data-testid="guide-bar" data-mode="twin" aria-label="Guided walk, read only">
        <p data-testid="guide-step">
          <strong>
            {page.kind === "step"
              ? stepLabel(page.step)
              : page.kind === "preview"
                ? `Preview: ${page.what}`
                : "Guided walk on the reference treasury"}
          </strong>
        </p>
        <p data-testid="guide-honest">{TWIN_LINE}</p>
        <p data-testid="guide-next">{twinNext(page, path)}</p>
        <p>{leave}</p>
      </section>
    );
  }

  const pointer =
    truth !== undefined && !(page.kind === "step" && page.step === truth) ? (
      <>
        Your next step is step {truth} of {STEP_COUNT}, {STEP_NAMES[truth]}.{" "}
        <Link
          href={stepHref(truth, record, guide.derived?.step ? guide.derived.proposal : undefined)}
          data-testid="guide-goto"
        >
          Go there
        </Link>
      </>
    ) : truth !== undefined &&
      onStepPage(truth, record, path, guide.derived?.step ? guide.derived.proposal : undefined) ? (
      (HERE[truth] ?? "")
    ) : null;
  const before = ownBefore(page);

  return (
    <section data-testid="guide-bar" data-mode="own" aria-label="Guided route">
      <p data-testid="guide-step">
        <strong>
          {page.kind === "step" ? stepLabel(page.step) : "Guided route: where you are"}
        </strong>
      </p>
      {page.kind === "step" ? <p data-testid="guide-honest">{STEP_HONESTY[page.step]}</p> : null}
      {record.treasury !== undefined && guide.derived && (
        <p data-testid="guide-because">{guide.derived.because}</p>
      )}
      {guide.derived?.stale && <p role="alert">{guide.derived.stale}</p>}
      {record.treasury !== undefined && guide.reading && !guide.derived && (
        <p data-testid="guide-reading">Reading the chain and the pool to find your step.</p>
      )}
      {record.treasury !== undefined && !guide.reading && guide.derived?.step === undefined && (
        <p>
          <button type="button" data-testid="guide-again" onClick={guide.refresh}>
            Read again
          </button>
        </p>
      )}
      {pointer && <p data-testid="guide-next">{pointer}</p>}
      {before && <p data-testid="guide-before">{before}</p>}
      <p>{leave}</p>
    </section>
  );
}

/** Before the treasury exists, the first two steps are links back. */
function ownBefore(page: PageStep): ReactNode {
  if (page.kind !== "step") return null;
  if (page.step === 1) {
    return (
      <>
        Next: <Link href={stepHref(2, undefined)}>step 2, {STEP_NAMES[2]}</Link>, or{" "}
        <Link href="/create">step 3, {STEP_NAMES[3]}</Link>.
      </>
    );
  }
  if (page.step === 2) {
    return (
      <>
        Open the reference payout from its line in the list, then{" "}
        <Link href="/create">go on to step 3, {STEP_NAMES[3]}</Link>. Before it:{" "}
        <Link href="/">step 1, {STEP_NAMES[1]}</Link>.
      </>
    );
  }
  if (page.step === 3) {
    return (
      <>
        Earlier steps: <Link href="/">step 1, {STEP_NAMES[1]}</Link> and{" "}
        <Link href={stepHref(2, undefined)}>step 2, {STEP_NAMES[2]}</Link>.
      </>
    );
  }
  return null;
}

/** The read-only walk's pointer: steps 1, 2 and 7 on the reference treasury, then the previews. */
function twinNext(page: PageStep, path: string): ReactNode {
  const ref = REFERENCE_TREASURY;
  if (ref === undefined) return "There is no reference treasury configured to walk.";
  if (page.kind === "preview") {
    return (
      <>
        Draft a change and read what it would do. Nothing is signed or posted.{" "}
        <Link href={`/treasury/${ref}?step=7`}>Back to the books</Link>.
      </>
    );
  }
  if (page.kind === "none") {
    return <Link href="/">Back to the first page</Link>;
  }
  switch (page.step) {
    case 1:
      return (
        <>
          Press "Now let the pool lie" above, then{" "}
          <Link href={`/treasury/${ref}`} data-testid="guide-twin-next">
            step 2, {STEP_NAMES[2]}
          </Link>
          .
        </>
      );
    case 2:
      return path.startsWith("/proposal/") ? (
        <>
          This is what steps 3 to 6 make: a payout proposed, approved by two signers and executed.{" "}
          <Link href={`/treasury/${ref}?step=7`} data-testid="guide-twin-next">
            Step 7, {STEP_NAMES[7]}
          </Link>
          .
        </>
      ) : (
        <>
          Open the reference payout from its line in the list below (
          {short(REFERENCE_PAYOUT_PROPOSAL)}
          ...), or go straight to{" "}
          <Link href={`/treasury/${ref}?step=7`} data-testid="guide-twin-next">
            step 7, {STEP_NAMES[7]}
          </Link>
          .
        </>
      );
    default:
      return path === "/" ? (
        <>
          Press "Use the reference payout's id" in the box below, then Verify. Then preview:{" "}
          <Link href={`/govern/${ref}`} data-testid="guide-preview-govern">
            {PREVIEW_GOVERN}
          </Link>{" "}
          <Link href={`/treasury/${ref}?step=orders`} data-testid="guide-preview-order">
            {PREVIEW_ORDER}
          </Link>
          .
        </>
      ) : (
        <>
          The books above prove the history.{" "}
          <Link href="/?step=7" data-testid="guide-twin-next">
            Verify the payout's id
          </Link>
          . Then preview:{" "}
          <Link href={`/govern/${ref}`} data-testid="guide-preview-govern">
            {PREVIEW_GOVERN}
          </Link>{" "}
          <Link href={`/treasury/${ref}?step=orders`} data-testid="guide-preview-order">
            {PREVIEW_ORDER}
          </Link>
          .
        </>
      );
  }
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
    <small data-testid="guide-cost">A guided route over the real pages: {GUIDE_COST_LINE}</small>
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
            <Link href={`/?step=7`} data-testid="guide-verify">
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
