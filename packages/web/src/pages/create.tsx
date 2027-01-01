import {
  type CreateOutcome,
  checkTypedId,
  formatAmount,
  type PreparedCreate,
  passkeyLabel,
  priceWarning,
  rentLines,
  ruleSummary,
  setupApprovalsSentence,
  uniqueFindings,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { neededLine } from "../data/approve.js";
import {
  type CreateForm,
  createButtonLabel,
  createRefusal,
  draftRemoval,
  FUND_BUTTON_LABEL,
  FUND_NOTE,
  fundTreasury,
  newCreator,
  noCreation,
  type PriceRead,
  payerForNextPlan,
  planCreate,
  postRemoval,
  promptLine,
  proposerOf,
  readPriceWarning,
  runPlan,
  type ShownStep,
} from "../data/create.js";
import {
  browserListStore,
  type CreationRecord,
  creationLine,
  creationsOf,
} from "../data/creation-record.js";
import { withDeadline } from "../data/deadline.js";
import {
  addGuideTransactions,
  announceGuide,
  canMakePasskeys,
  GUIDE_LIMIT,
  GUIDE_PASSKEY_NAMES,
  makePasskeysLabel,
  noteGuide,
  passkeyNamesLine,
} from "../data/guide.js";
import { type RegisteredLine, registerPasskeyLine, rememberedPasskeys } from "../data/passkey.js";
import { REFERENCE_TREASURY } from "../data/reference.js";
import { linesOf } from "../data/signing.js";
import { failureLines } from "../data/text.js";
import {
  Asks,
  Button,
  ButtonLink,
  Checkbox,
  Confirmation,
  ConfirmStep,
  Disclosure,
  FieldHelp,
  KeyValue,
  Notice,
  Page,
  PageHead,
  PageSection,
  Select,
  Steps,
  TextField,
  Timeline,
  useToast,
} from "../design/kit/index.js";
import { Link, useNavigationHold } from "../router.js";
import { useGuide } from "./guide.js";
import { loadKit } from "./kit.js";
import { CommandNote, Screen, StillNeeded, WalletCaveat } from "./parts.js";
import type { PageProps } from "./props.js";
import { Retry, StillWaiting } from "./waiting.js";

const browserStore = browserListStore;
const noStore = { getItem: () => null, setItem: () => undefined };

const explorer = (tx: string): string => `https://stellar.expert/explorer/testnet/tx/${tx}`;

const CLOSED_FULL =
  "If this page closes before it says the treasury is finished: the account already exists from the first step and holds no funds. Until the last step it still has the setup rule 0, held by your governance signers at the governance threshold, so it is no weaker than the finished treasury, but it is not finished: do not fund it. The key that pays for this creation is lost with the page, but the creation can be finished later: open Finish a treasury you started in the browser that began it, and the chain shows what is done and what is left. That page makes a new paying key for the rest.";
const CLOSED_HANDOVER =
  "If this page closes before the team removes rule 0: the key that pays for this creation holds rule 0 alone and is lost with the page, so nobody can use rule 0 after that, but the treasury is not safe to fund until the team's governance signers remove it with a proposal. This page can post that proposal while it is open if a signer's passkey is held in this browser.";

/** The steps of the route, in the words the guide bar uses for the same three (Fund it, Propose a payout). */
const ROUTE = [
  { label: "Make the passkeys" },
  { label: "Check the plan" },
  { label: "Create the treasury" },
  { label: "Fund it" },
  { label: "Propose a payout" },
] as const;

type Phase = "idle" | "planning" | "ready" | "creating" | "done" | "stopped";

/** Where a message belongs: beside the control that caused it. */
type Place = "passkeys" | "plan" | "create" | "fund" | "removal";
const NO_MESSAGE: { text: string; at: Place } = { text: "", at: "passkeys" };

const PLACE_TITLE: Record<Place, string> = {
  passkeys: "A passkey was not made",
  plan: "The plan was not made",
  create: "The creation stopped",
  fund: "Funding did not finish",
  removal: "The proposal was not posted",
};

/** What a passkey prompt that ended early says: closed by the person, or a reason of the device. */
function passkeyProblem(e: unknown, made: number, total: number): string {
  const said = failureLines(e);
  const closed =
    (e instanceof Error && e.name === "NotAllowedError") ||
    /not allowed|cancel|abort|timed out|closed/i.test(said);
  const lead = closed ? "You closed the passkey prompt, or it timed out." : said;
  if (made === 0) return `${lead}\nNo passkey was made. Press the button again when you are ready.`;
  return `${lead}\n${made} of ${total} passkeys were made and are added below. Make the missing ones one at a time under "Add a passkey or a wallet yourself", or press the button again for a whole new set.`;
}

/** The plan in words: who signs, what each rule asks for, how it is set up and what it costs. */
function planFacts(
  p: PreparedCreate,
  form: CreateForm,
): { readonly key: string; readonly value: ReactNode }[] {
  const { plan } = p;
  const held = plan.input.signers.filter((s) => s.here).length;
  const governance = plan.rules.find((r) => r.role === "governance");
  const payout = plan.rules.find((r) => r.role === "payout");
  const limit = form.noLimit
    ? ", with no limit"
    : `, up to ${form.limit} XLM a ${form.period} through this rule`;
  return [
    {
      key: "Signers",
      value: `${plan.input.signers.length}, ${held} of them passkeys held in this browser`,
    },
    {
      key: "Changing the rules",
      value: `${plan.governanceThreshold} of ${governance?.signers.length ?? plan.input.signers.length} governance signers must approve a change to the rules`,
    },
    {
      key: "Paying out",
      value: `${plan.payoutThreshold} of ${payout?.signers.length ?? plan.input.signers.length} signers must approve a payout${limit}`,
    },
    {
      key: "How it is set up",
      value:
        plan.mode === "full"
          ? "In full: this page carries the whole setup out, and the setup rule is removed at the end."
          : "In two parts: the setup rule stays until your governance signers remove it with a proposal.",
    },
    {
      key: "What it costs",
      value: `About ${formatAmount(p.cost.total)} XLM in network fees and rent, paid by a key made for this creation and funded by the faucet. It costs you nothing real.`,
    },
  ];
}

/** A warning beside the cost when the network's fees are higher than the plan was measured at. */
function feeNotice(p: PreparedCreate): ReactNode {
  const text = priceWarning(p.prices);
  return text === undefined ? null : (
    <Notice tone="warning" title="Fees are high right now, so this plan costs more than usual">
      {text}
    </Notice>
  );
}

/** A line of what a button will do, said before it is pressed: which of the four kinds, and what it asks. */
function Before({
  asks,
  children,
}: {
  asks: readonly ("read" | "passkey" | "chain" | "faucet")[];
  children: ReactNode;
}) {
  return (
    <div>
      <Asks asks={asks} />
      <FieldHelp>{children}</FieldHelp>
    </div>
  );
}

export function CreatePage({ app }: PageProps) {
  const store = browserStore() ?? noStore;
  const host = window.location.hostname;
  const guide = useGuide();
  const toast = useToast();
  // The page is the same however it was reached: the header's Create and the first page's Make your
  // own open the same controls, a limit is suggested and the thresholds are left at their defaults.
  // The guide adds only its bar.
  const [held, setHeld] = useState<RegisteredLine[]>(() => rememberedPasskeys(store, host));
  const [form, setForm] = useState<CreateForm>({
    name: "",
    signers: "",
    limit: GUIDE_LIMIT,
    noLimit: false,
    period: "day",
    governance: "",
    payout: "",
    token: "",
    tokenLimit: "",
    tokenNoLimit: false,
  });
  const [passkeyName, setPasskeyName] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [msg, setMsg] = useState(NO_MESSAGE);
  const message = msg.text;
  const say = (text: string, at: Place): void => setMsg({ text, at });
  const [prepared, setPrepared] = useState<PreparedCreate | undefined>();
  const [typed, setTyped] = useState("");
  const [yes, setYes] = useState(false);
  const [steps, setSteps] = useState<ShownStep[]>([]);
  const [promptText, setPromptText] = useState("");
  const [kept, setKept] = useState<CreationRecord[]>(() => creationsOf(store, app.network.name));
  const [recordLost, setRecordLost] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [outcome, setOutcome] = useState<CreateOutcome | undefined>();
  const [stopped, setStopped] = useState("");
  const [funded, setFunded] = useState("");
  const [fundRentPage, setFundRentPage] = useState(false);
  const [funding, setFunding] = useState(false);
  const [removal, setRemoval] = useState<{ text: string; id?: string } | undefined>();
  const [madeNote, setMadeNote] = useState("");
  // The paying key lives only here: in memory, made when the plan is first checked, never saved.
  const creator = useRef<Keypair | undefined>(undefined);
  // The part of the page that shows a creation's progress: a result that lands while it is out of
  // sight is also said in a toast.
  const progress = useRef<HTMLDivElement>(null);
  const refusal = createRefusal(app);
  // The fees are read once when the page opens, before anyone registers a passkey or starts a prompt.
  const [prices, setPrices] = useState<PriceRead | undefined>();
  useEffect(() => {
    if (refusal) return;
    let current = true;
    void readPriceWarning(app).then((r) => {
      if (current) setPrices(r);
    });
    return () => {
      current = false;
    };
  }, [app, refusal]);

  // A creation that is running, or a handover whose rule 0 is still in place, is lost with the page.
  const leaving = phase === "creating" || outcome?.result.bootstrapRemoved === false;
  useEffect(() => {
    if (!leaving) return;
    const guard = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [leaving]);

  useNavigationHold(
    phase === "creating",
    "A treasury is being created in this tab. If you leave this page the creation goes on with nothing on screen: a passkey prompt can appear with no explanation, and coming back shows an empty form while the first run is still working.",
  );

  /** True when the part of the page that shows the progress is out of sight, or the tab is in the background. */
  function awayFromProgress(): boolean {
    if (document.hidden) return true;
    const box = progress.current?.getBoundingClientRect();
    return box === undefined || box.bottom < 0 || box.top > window.innerHeight;
  }

  function edit<K extends keyof CreateForm>(key: K, value: CreateForm[K]): void {
    // The plan being made is the one that was checked: nothing is edited while it is created.
    if (phase === "creating") return;
    setForm((f) => ({ ...f, [key]: value }));
    setPrepared(undefined);
    setTyped("");
    setYes(false);
    setMsg(NO_MESSAGE);
    if (phase === "ready" || phase === "planning") setPhase("idle");
  }

  async function addPasskey(): Promise<void> {
    setMsg(NO_MESSAGE);
    try {
      const { passkeyMaker } = await import("../signers/kits.js");
      const made = await registerPasskeyLine(app, passkeyMaker(app.network), store, passkeyName);
      setHeld((rows) => [...rows, made]);
      edit("signers", `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}${made.line}`);
      setPasskeyName("");
      setMadeNote(`Passkey "${made.name}" made and added as a signer.`);
    } catch (e) {
      say(passkeyProblem(e, 0, 1), "passkeys");
    }
  }

  const [making, setMaking] = useState(0);

  /** The one press: the named passkeys (three people and a backup), each a prompt of the device, added as signers. */
  async function makeNamedPasskeys(): Promise<void> {
    setMsg(NO_MESSAGE);
    setMadeNote("");
    setMaking(1);
    const made: RegisteredLine[] = [];
    let problem = "";
    try {
      const { passkeyMaker } = await import("../signers/kits.js");
      for (const name of GUIDE_PASSKEY_NAMES) {
        setMaking(made.length + 1);
        made.push(await registerPasskeyLine(app, passkeyMaker(app.network), store, name));
      }
    } catch (e) {
      problem = passkeyProblem(e, made.length, GUIDE_PASSKEY_NAMES.length);
    }
    if (made.length > 0) {
      setHeld((rows) => [...rows, ...made]);
      edit(
        "signers",
        `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}${made.map((m) => m.line).join("\n")}`,
      );
    }
    if (problem === "" && made.length > 0) {
      setMadeNote(`${made.length} passkeys made: ${made.map((m) => m.name).join(", ")}.`);
    }
    // Said after the signers were set: setting them clears the page's message, and a stop must stay said.
    if (problem !== "") say(problem, "passkeys");
    setMaking(0);
  }

  async function addWallet(): Promise<void> {
    setMsg(NO_MESSAGE);
    try {
      const { varialKit } = await import("../signers/kits.js");
      const address = await varialKit(app.network).connect();
      edit(
        "signers",
        `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}delegated:${address}`,
      );
      setMadeNote("Your wallet was added as a signer.");
    } catch (e) {
      say(failureLines(e), "passkeys");
    }
  }

  const call = useRef(0);

  /** A new plan starts from nothing of the last one: its result, its steps, its funding and its paying key. */
  function clearLastCreation(): void {
    creator.current = payerForNextPlan(outcome !== undefined, creator.current);
    const none = noCreation();
    setOutcome(none.outcome);
    setSteps(none.steps);
    setStopped(none.stopped);
    setFunded(none.funded);
    setFundRentPage(false);
    setRemoval(none.removal);
    setPromptText(none.promptText);
    setRecordLost(none.recordLost);
  }

  async function check(): Promise<void> {
    if (phase === "creating") return;
    const mine = ++call.current;
    setPhase("planning");
    setCheckFailed(false);
    setMsg(NO_MESSAGE);
    setPrepared(undefined);
    setTyped("");
    setYes(false);
    clearLastCreation();
    try {
      creator.current ??= newCreator();
      const payer = creator.current;
      const made = await withDeadline("the Soroban RPC", () => planCreate(app, form, held, payer));
      if (mine !== call.current) return;
      setPrepared(made);
      setPhase("ready");
    } catch (e) {
      if (mine !== call.current) return;
      say(failureLines(e), "plan");
      setCheckFailed(true);
      setPhase("idle");
    }
  }

  /** A creation that stopped: said beside its button, and in a toast that stays, with the way to finish it. */
  function stoppedToast(): void {
    toast({
      tone: "error",
      stay: true,
      title: "Creation stopped",
      text: "Nothing more was sent. The chain shows what is done and what is left.",
      action: <Link href="/create/resume">Finish a treasury you started</Link>,
    });
  }

  async function create(p: PreparedCreate): Promise<void> {
    const key = creator.current;
    if (!key) return;
    setPhase("creating");
    setMsg(NO_MESSAGE);
    setSteps([]);
    setStopped("");
    setPromptText("");
    setRecordLost(false);
    setOutcome(undefined);
    setFunded("");
    setRemoval(undefined);
    let kit: Awaited<ReturnType<typeof loadKit>>;
    try {
      kit = await loadKit(app);
    } catch (e) {
      // Nothing was funded or sent yet: the page is as it was, and the button works again.
      say(
        `The signing code could not be loaded (${failureLines(e)}). Nothing was created and nothing was funded. Check the connection and press Create the treasury again.`,
        "create",
      );
      setPhase("ready");
      return;
    }
    let ended: Awaited<ReturnType<typeof runPlan>>;
    // What the guide keeps of this creation: the account as soon as it exists, and the transactions.
    const landed: { what: string; hash: string }[] = [];
    try {
      ended = await runPlan(app, p, key, kit, {
        onStep: (s) => {
          setSteps((rows) => [...rows, s]);
          if (s.txHash && /^[0-9a-f]{64}$/.test(s.txHash)) {
            landed.push({ what: s.step.slice(0, 80), hash: s.txHash });
          }
          if (s.id === "deploy" && s.detail && /^C[A-Z2-7]{55}$/.test(s.detail)) {
            noteGuide(store, app.network.name, { treasury: s.detail }, app.now());
            announceGuide();
          }
        },
        onPrompt: (info) => setPromptText(promptLine(info)),
        store,
        signerLines: linesOf(form.signers),
        form: {
          limit: form.limit,
          noLimit: form.noLimit,
          period: form.period,
          governance: form.governance,
          payout: form.payout,
          token: form.token ?? "",
          tokenLimit: form.tokenLimit ?? "",
          tokenNoLimit: form.tokenNoLimit ?? false,
        },
        onRecordLost: () => setRecordLost(true),
      });
    } catch (e) {
      // The run reports its own stops; this is a failure it did not expect. The chain, not this
      // page, says how far it got.
      setPromptText("");
      setKept(creationsOf(store, app.network.name));
      say(
        `The creation stopped unexpectedly (${failureLines(e)}). The chain shows how far it got: open Finish a treasury you started to see what is done and what is left.`,
        "create",
      );
      setPhase("stopped");
      stoppedToast();
      return;
    }
    setPromptText("");
    setKept(creationsOf(store, app.network.name));
    noteGuide(
      store,
      app.network.name,
      {
        ...(ended.outcome ? { treasury: ended.outcome.result.account } : {}),
        txs: landed.slice(-20),
      },
      app.now(),
    );
    announceGuide();
    if (ended.outcome) {
      setOutcome(ended.outcome);
      setPhase("done");
      if (awayFromProgress()) {
        toast(
          ended.outcome.result.bootstrapRemoved
            ? {
                tone: "success",
                title: "Your treasury is ready",
                text: "It is safe to fund. Next: fund it with free test coins.",
              }
            : {
                tone: "warning",
                title: "Your treasury is made but not finished",
                text: "Do not fund it yet: setup rule 0 is still in place.",
              },
        );
      }
    } else {
      setStopped(ended.stopped ?? "");
      say(ended.error ?? "The creation stopped.", "create");
      setPhase("stopped");
      stoppedToast();
    }
  }

  const [fundLine, setFundLine] = useState("");

  async function fund(account: string): Promise<void> {
    if (funding) return;
    setMsg(NO_MESSAGE);
    setFunding(true);
    setFundLine("Asking the faucet for free test coins...");
    try {
      const made = await fundTreasury(app, account, (line) => setFundLine(line));
      setFunded(made.text);
      setFundRentPage(made.rentPage === true);
      addGuideTransactions(browserStore(), app.network.name, made.transactions, app.now());
      announceGuide();
      if (awayFromProgress()) {
        toast({
          tone: "success",
          title: "Funded with free test coins",
          text: "Next: propose a payout.",
        });
      }
    } catch (e) {
      say(failureLines(e), "fund");
    } finally {
      setFunding(false);
      setFundLine("");
    }
  }

  async function postRemovalProposal(p: PreparedCreate, account: string): Promise<void> {
    const proposer = proposerOf(p.plan);
    if (!proposer) return;
    setMsg(NO_MESSAGE);
    try {
      const draft = await draftRemoval(app, account, proposer);
      setRemoval({ text: draft.removal.text });
      const { passkeyKit } = await import("../signers/kits.js");
      const posted = await postRemoval(app, draft, proposer, passkeyKit(app.network));
      setRemoval({ text: draft.removal.text, id: posted.id });
    } catch (e) {
      say(failureLines(e), "removal");
    }
  }

  const typedOk = prepared !== undefined && checkTypedId({ token: prepared.plan.token }, typed);
  const canCreate =
    prepared !== undefined && prepared.short === undefined && typedOk && yes && phase === "ready";
  const result = outcome?.result;
  const complete = result?.bootstrapRemoved === true;
  const proposer = prepared ? proposerOf(prepared.plan) : undefined;

  /** The message of this place, as an alert beside the control that caused it. */
  const problem = (at: Place): ReactNode =>
    msg.text !== "" && msg.at === at ? (
      <Notice tone="error" title={PLACE_TITLE[at]} testId="create-message">
        {msg.text.split("\n").map((line) => (
          <p key={line}>{line}</p>
        ))}
      </Notice>
    ) : null;

  // Where the person is on the route: passkeys, plan, create, fund, propose.
  const haveSigners = form.signers.trim() !== "";
  let current = 0;
  if (haveSigners) current = 1;
  if (prepared) current = 2;
  if (result) current = complete ? 3 : 2;
  if (complete && funded !== "") current = 4;
  const failed = phase === "stopped" || (result !== undefined && !complete);
  const signerCount = linesOf(form.signers).length;
  const makeLabel = makePasskeysLabel(GUIDE_PASSKEY_NAMES.length);

  const head = (
    <PageHead
      label="Make your own treasury"
      title="Make your own treasury"
      lead="Four passkeys on this device, a spending rule, then one press. Test network only: it costs nothing but free test coins."
      status="Test network"
      tone="info"
    />
  );

  if (refusal) {
    return (
      <Page head={head} state="unavailable">
        <Notice
          tone="error"
          title="A treasury cannot be made here"
          action={
            REFERENCE_TREASURY !== undefined ? (
              <ButtonLink href={`/treasury/${REFERENCE_TREASURY}`} press="line" size="s">
                Look at the example treasury
              </ButtonLink>
            ) : undefined
          }
        >
          {refusal}
        </Notice>
      </Page>
    );
  }

  const side = (
    <>
      <p data-testid="guide-twin-offer">
        {canMakePasskeys() ? (
          "No passkey on this device? "
        ) : (
          <strong>This browser offers no passkeys. </strong>
        )}
        <Link href="/" onClick={() => guide.start("twin")} data-testid="guide-twin-start">
          Walk the same route on the example treasury.
        </Link>
      </p>
      <div>
        <p>
          <Link href="/create/resume" data-testid="create-resume-link">
            Finish a treasury you started
          </Link>{" "}
          (a reload, a closed tab, another day: the chain shows what is done and what is left).
        </p>
      </div>
      {kept.length > 0 && (
        <div data-testid="create-kept">
          <h2>Creations started in this browser</h2>
          <p>
            Kept here as public data only (the account, the plan's code, the last step); no key is
            ever kept.
          </p>
          <ul>
            {kept.map((r) => (
              <li key={`${r.token}:${r.startedAt}`}>
                {creationLine(r)}
                {r.account && (
                  <>
                    {" "}
                    <Link href={`/treasury/${r.account}`}>Open the treasury</Link>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );

  return (
    <Page head={head} side={side} state="ready" testId="create-page">
      <section data-testid="create" data-state={phase} className="pg-stack">
        <div ref={progress}>
          <Steps
            steps={ROUTE}
            current={current}
            failed={failed}
            list
            label="Making a treasury"
            testId="create-progress"
          />
        </div>
        {prices?.kind === "warning" && (
          <Notice tone="warning" title="The network's fees are high" testId="create-price-warning">
            {prices.text}
          </Notice>
        )}
        {prices?.kind === "unreadable" && (
          <Notice tone="info" testId="create-price-unreadable">
            The network's fees could not be read just now. The plan shows the cost before anything
            is sent.
          </Notice>
        )}
        <fieldset data-testid="create-form" disabled={phase === "creating"} className="pg-stack">
          <PageSection
            title="1. Make the passkeys"
            lead="Each signer is a passkey: a key kept on a device and unlocked by you. Four is the default, three people and a backup. The account that pays for the creation is a key made in this page for this creation only: it lives in memory, is never one of your signers and is never saved."
            id="create-passkeys"
          >
            <ConfirmStep
              testId="guide-passkeys"
              title={`Make ${GUIDE_PASSKEY_NAMES.length} passkeys on this device`}
              asks={["passkey"]}
              undo={`Your browser asks ${GUIDE_PASSKEY_NAMES.length} times to make a passkey on this device. They stay on this device and are never sent anywhere. You can delete them in your device's settings.`}
              action={
                <Button
                  data-testid="guide-make-passkeys"
                  disabled={making > 0 || !canMakePasskeys()}
                  onClick={() => void makeNamedPasskeys()}
                >
                  {making > 0
                    ? `Making passkey ${making} of ${GUIDE_PASSKEY_NAMES.length}...`
                    : makeLabel}
                </Button>
              }
            >
              <FieldHelp>
                {canMakePasskeys()
                  ? passkeyNamesLine(GUIDE_PASSKEY_NAMES)
                  : "Off: this browser offers no passkeys. Walk the route on the example treasury instead (on the right)."}
              </FieldHelp>
            </ConfirmStep>
            {making > 0 && (
              <Notice
                tone="info"
                busy
                title={`Making passkey ${making} of ${GUIDE_PASSKEY_NAMES.length}`}
              >
                Your device is asking now. Each passkey stays on this device.
              </Notice>
            )}
            {problem("passkeys")}
            {madeNote !== "" && msg.text === "" && making === 0 && (
              <Confirmation
                tone="success"
                title={madeNote}
                next={`${signerCount} signer${signerCount === 1 ? "" : "s"} in the treasury. Check the plan below.`}
              />
            )}
            {held.length > 0 && (
              <ul data-testid="create-held">
                {held.map((h) => (
                  <li key={h.line}>
                    {h.name}: {passkeyLabel(h.fingerprint)} (check {h.check}){" "}
                    {form.signers.includes(h.line) ? (
                      "is a signer"
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          edit(
                            "signers",
                            `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}${h.line}`,
                          )
                        }
                      >
                        Add as a signer
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <Disclosure summary="Add a passkey or a wallet yourself, or edit the signer lines">
              <p>
                One signer per line: a passkey line from the Add a passkey page, or{" "}
                <code>delegated:G...</code> for a wallet. Four signers with one kept as a backup is
                the default; with three, the plan warns you. A passkey made here can approve here.
              </p>
              <label className="kf-label" htmlFor="create-signers-box">
                Signer lines
              </label>
              <textarea
                id="create-signers-box"
                name="signers"
                data-testid="create-signers"
                rows={6}
                spellCheck={false}
                value={form.signers}
                onChange={(e) => edit("signers", e.target.value)}
              />
              <TextField
                label="Name of a new passkey"
                name="passkey-name"
                data-testid="create-passkey-name"
                value={passkeyName}
                onChange={(e) => setPasskeyName(e.target.value)}
              />
              <Before asks={["passkey"]}>
                Makes one passkey on this device and adds it as a signer. It cannot be undone, but a
                passkey that is not a signer is harmless.
              </Before>
              <Button
                press="line"
                data-testid="create-add-passkey"
                onClick={() => void addPasskey()}
              >
                Register a passkey here and add it as a signer
              </Button>
              <Before asks={["passkey"]}>
                Asks your wallet extension for its address and adds it as a signer. Nothing is sent.
              </Before>
              <Button press="line" data-testid="create-add-wallet" onClick={() => void addWallet()}>
                Add my wallet as a signer
              </Button>
              <WalletCaveat />
            </Disclosure>
          </PageSection>

          <PageSection
            title="2. Set the spending rule"
            lead="One rule says how much a payout may send. Nothing moves without the approvals it needs."
            id="create-rules-section"
          >
            <p data-testid="create-tokens-say">
              {(form.token ?? "").trim() === ""
                ? "This treasury will pay XLM only: a payout of any other token is refused by the rules until a governance proposal adds a rule for it. You can add one more token below now."
                : "This treasury will pay XLM and the token named below, each with its own limit. A payout of any other token is refused by the rules until a governance proposal adds a rule for it."}
            </p>
            <TextField
              label="Name (optional, your own label)"
              name="name"
              value={form.name}
              onChange={(e) => edit("name", e.target.value)}
            />
            <TextField
              label="Most XLM a payout rule lets through"
              name="limit"
              data-testid="create-limit"
              value={form.limit}
              disabled={form.noLimit}
              inputMode="decimal"
              onChange={(e) => edit("limit", e.target.value)}
              after={
                <FieldHelp>
                  <span data-testid="guide-limit-note">
                    Suggested: {GUIDE_LIMIT} XLM a day, filled in. The approval thresholds are left
                    empty on purpose: the default for your signers applies, and the plan shows it.
                  </span>
                </FieldHelp>
              }
            />
            <Select
              label="Per"
              name="period"
              value={form.period}
              options={[
                { value: "day", label: "day" },
                { value: "week", label: "week" },
              ]}
              onChange={(e) => edit("period", e.target.value as CreateForm["period"])}
            />
            <Checkbox
              label="No limit"
              name="no-limit"
              checked={form.noLimit}
              onChange={(e) => edit("noLimit", e.target.checked)}
            />
            <Disclosure summary="More options: a second token, and how many approvals are needed">
              <TextField
                label="Second token to pay, optional (a token contract address, or CODE:ISSUER)"
                name="token"
                data-testid="create-token"
                value={form.token ?? ""}
                onChange={(e) => edit("token", e.target.value)}
              />
              {(form.token ?? "").trim() !== "" && (
                <>
                  <TextField
                    label="Most of the second token a payout rule lets through, in its own units (the period is the one above)"
                    name="token-limit"
                    data-testid="create-token-limit"
                    value={form.tokenLimit ?? ""}
                    disabled={form.tokenNoLimit ?? false}
                    onChange={(e) => edit("tokenLimit", e.target.value)}
                  />
                  <Checkbox
                    label="No limit on the second token"
                    name="token-no-limit"
                    checked={form.tokenNoLimit ?? false}
                    onChange={(e) => edit("tokenNoLimit", e.target.checked)}
                  />
                </>
              )}
              <TextField
                label="Approvals governance needs (empty: the default for the signers)"
                name="governance"
                data-testid="create-governance"
                value={form.governance}
                inputMode="numeric"
                onChange={(e) => edit("governance", e.target.value)}
              />
              <TextField
                label="Approvals a payout needs (empty: the default)"
                name="payout"
                data-testid="create-payout"
                value={form.payout}
                inputMode="numeric"
                onChange={(e) => edit("payout", e.target.value)}
              />
            </Disclosure>
          </PageSection>

          <PageSection title="3. Check the plan" id="create-check-section">
            <Before asks={["read"]}>
              Checks the plan and its cost against Stellar. Nothing is sent, and nothing is funded.
            </Before>
            <div>
              <Button
                data-testid="create-check"
                disabled={phase === "planning" || phase === "creating" || !haveSigners}
                onClick={() => void check()}
              >
                {phase === "planning" ? "Pricing the plan on Stellar..." : "Check the plan"}
              </Button>
            </div>
            {phase !== "planning" && phase !== "creating" && !haveSigners && (
              <StillNeeded
                text={neededLine(["at least one signer: a passkey made above, or a signer line"])}
              />
            )}
            <StillWaiting
              active={phase === "planning"}
              what="the Soroban RPC to price the plan (nothing is funded or sent while it is checked)"
              onRetry={() => void check()}
            />
            {problem("plan")}
            {phase === "idle" && checkFailed && message !== "" && haveSigners && (
              <p>
                <Retry onRetry={() => void check()} />
              </p>
            )}
          </PageSection>
        </fieldset>

        {prepared && (
          <PageSection title="4. Create the treasury" id="create-go-section">
            <div data-testid="create-plan" data-state={prepared.plan.mode}>
              <KeyValue testId="create-plan-words" items={planFacts(prepared, form)} />
              {feeNotice(prepared)}
              {prepared.short && (
                <Notice tone="error" title="The plan is short of funds">
                  {prepared.short}
                </Notice>
              )}
              <p data-testid="create-prompts">{setupApprovalsSentence(prepared.plan)}</p>
              <p data-testid="create-closed">
                {prepared.plan.mode === "full" ? CLOSED_FULL : CLOSED_HANDOVER}
              </p>
              <Disclosure summary="The whole plan, line by line">
                <Screen testid="create-plan-text" text={prepared.text} />
              </Disclosure>
              <ConfirmStep
                title="Create the treasury"
                asks={["faucet", "passkey", "chain"]}
                undo="The treasury cannot be deleted, but it holds nothing until you fund it. If the tab closes, you can finish it later from Finish a treasury you started."
                action={
                  <Button
                    data-testid="create-go"
                    disabled={!canCreate}
                    onClick={() => void create(prepared)}
                  >
                    {phase === "creating"
                      ? "Creating the treasury..."
                      : createButtonLabel(prepared.plan)}
                  </Button>
                }
              >
                <TextField
                  label={`Type the plan's code, ${prepared.plan.token}, to create it`}
                  name="typed-code"
                  data-testid="create-typed"
                  value={typed}
                  disabled={phase === "creating"}
                  onChange={(e) => setTyped(e.target.value)}
                />
                <Checkbox
                  label="I have read the plan and what happens if this page closes, and create the treasury"
                  name="yes"
                  data-testid="create-yes"
                  checked={yes}
                  disabled={phase === "creating"}
                  onChange={(e) => setYes(e.target.checked)}
                />
              </ConfirmStep>
              {phase === "ready" && (
                <StillNeeded
                  text={neededLine([
                    ...(prepared.short !== undefined
                      ? ["the shortfall named above made up (nothing can be created until then)"]
                      : []),
                    ...(typedOk ? [] : [`the plan's code ${prepared.plan.token} typed in the box`]),
                    ...(yes ? [] : ["the box ticked that says you have read the plan"]),
                  ])}
                />
              )}
              {problem("create")}
            </div>
          </PageSection>
        )}
        {!prepared && problem("create")}

        {(phase === "creating" || steps.length > 0 || recordLost) && (
          <PageSection title="What is happening" id="create-progress-section">
            {phase === "creating" && (
              <Notice tone="info" busy title="Creating the treasury">
                <span data-testid="create-prompt-line">
                  {promptText === "" ? "Working: no passkey prompt is open." : promptText}
                </span>
              </Notice>
            )}
            {recordLost && (
              <Notice
                tone="warning"
                title="This browser could not keep the record"
                testId="create-record-lost"
              >
                Its storage is unavailable. Copy the account address from the first step before you
                close this page.
              </Notice>
            )}
            {steps.length > 0 && (
              <div data-testid="create-steps">
                <Timeline
                  label="Transactions of this creation, in order"
                  items={steps.map((s, n) => ({
                    // A step is shown once and never reordered, so its place in the list names it.
                    id: `${n}:${s.step}`,
                    at: `Step ${n + 1}`,
                    tone: "success" as const,
                    title: (
                      <span data-testid="create-step">
                        {s.step}
                        {s.txHash && (
                          <>
                            {" "}
                            <a
                              href={explorer(s.txHash)}
                              data-testid="create-step-tx"
                              target="_blank"
                              rel="noreferrer noopener"
                            >
                              {s.txHash.slice(0, 12)}
                            </a>
                          </>
                        )}
                        {s.detail && <> {s.detail}</>}
                      </span>
                    ),
                  }))}
                />
              </div>
            )}
            {phase === "stopped" && stopped && <Screen testid="create-stopped" text={stopped} />}
            {phase === "stopped" && (
              <p>
                <Link href="/create/resume">Finish a treasury you started</Link>
              </p>
            )}
          </PageSection>
        )}

        {outcome && result && prepared && (
          <PageSection
            title={complete ? "Your treasury" : "Your treasury, not finished"}
            id="create-result-section"
          >
            <div data-testid="create-result" data-state={complete ? "finished" : "not-finished"}>
              <KeyValue
                items={[
                  {
                    key: "Account",
                    value: <span data-testid="create-account">{result.account}</span>,
                  },
                  {
                    key: "Books",
                    value: outcome.registered
                      ? "Registered with the pool; they open at zero from the creation transaction."
                      : "Not registered with the pool: it keeps no books for this treasury yet. Open the treasury to register it.",
                  },
                ]}
              />
              {complete ? (
                <>
                  <Confirmation
                    tone="success"
                    title="Your treasury is ready and safe to fund"
                    testId="create-safe"
                    next="fund it with free test coins."
                  >
                    Setup rule 0 is removed and no Default rule is left.
                  </Confirmation>
                  <ConfirmStep
                    title="Fund the treasury with free test coins"
                    asks={["faucet", "chain"]}
                    undo="Free test coins cannot be returned and are worth nothing; nothing else changes."
                    action={
                      <Button
                        data-testid="create-fund"
                        disabled={funding}
                        onClick={() => void fund(result.account)}
                      >
                        {funding ? "Asking the faucet..." : FUND_BUTTON_LABEL}
                      </Button>
                    }
                  >
                    <FieldHelp>
                      <span data-testid="create-fund-note">{FUND_NOTE}</span>
                    </FieldHelp>
                  </ConfirmStep>
                  {funding && fundLine !== "" && (
                    <Notice tone="info" busy title="Funding the treasury">
                      {fundLine}
                    </Notice>
                  )}
                  {problem("fund")}
                  {funded !== "" && (
                    <Confirmation
                      tone="success"
                      title="Funded with free test coins"
                      next="propose a payout from it."
                      action={
                        fundRentPage ? (
                          <ButtonLink href={`/rent/${result.account}`} press="line" size="s">
                            Extend or restore rent
                          </ButtonLink>
                        ) : undefined
                      }
                    >
                      {funded}
                    </Confirmation>
                  )}
                  <p>
                    <Link href={`/propose/${result.account}`} data-testid="create-propose-link">
                      Propose a payout
                    </Link>{" "}
                    <Link href={`/treasury/${result.account}`} data-testid="create-treasury-link">
                      Open the treasury
                    </Link>
                  </p>
                </>
              ) : (
                <>
                  <div data-testid="create-handover">
                    <Notice tone="warning" title="This treasury is not safe to fund yet">
                      <p>
                        The team's rules are in place and match the plan, but setup rule 0 is still
                        there, and the key that made the treasury can change it alone through that
                        rule. Do not fund the treasury until rule 0 is gone.
                      </p>
                      <p>
                        Your governance signers finish it with one proposal under their own rule.
                        {proposer
                          ? " Press the button below to post it as the passkey held here, then the other signers approve it on its page."
                          : " No signer's passkey is held in this browser, so this page cannot post it: a signer posts it with the command line."}{" "}
                        If the governance rule cannot authorize the removal, the removal fails and
                        rule 0 stays: nothing locks.
                      </p>
                    </Notice>
                    <Disclosure summary="Also on the command line">
                      <p>
                        <code>{`carried govern remove-rule ${result.account} --rule 0 --key NAME`}</code>
                      </p>
                      <p>
                        <Link href="/docs/command-line">Every command line capability</Link>
                      </p>
                    </Disclosure>
                  </div>
                  {proposer && (
                    <div>
                      <Before asks={["passkey"]}>
                        Asks your passkey to sign a proposal that removes setup rule 0, and posts it
                        to the pool. Nothing changes until your governance signers approve it and it
                        is carried out.
                      </Before>
                      <Button
                        data-testid="create-remove-rule"
                        onClick={() => void postRemovalProposal(prepared, result.account)}
                      >
                        Propose removing rule 0 as the passkey held here
                      </Button>
                    </div>
                  )}
                  {problem("removal")}
                  {removal && (
                    <div data-testid="create-removal">
                      <Screen text={removal.text} />
                      {removal.id && (
                        <Confirmation
                          tone="success"
                          title="Proposed"
                          next={
                            <Link
                              href={`/proposal/${removal.id}`}
                              data-testid="create-removal-link"
                            >
                              Signers approve it on its page
                            </Link>
                          }
                        />
                      )}
                    </div>
                  )}
                </>
              )}
              <Disclosure summary="What was made: the rules, the checks and the rent">
                <Screen
                  testid="create-rules"
                  text={ruleSummary(result.rules, prepared.plan, result.account).join("\n")}
                />
                <Screen
                  testid="create-linter"
                  text={
                    uniqueFindings(result).length === 0
                      ? "Checks: nothing found."
                      : uniqueFindings(result)
                          .map((f) => `${f.severity.toLowerCase()}: ${f.message}`)
                          .join("\n")
                  }
                />
                <Screen
                  testid="create-rent"
                  text={rentLines(
                    outcome.rent,
                    result.account,
                    prepared.plan.input.extendDays,
                    "the extend step of the command line (carried extend ADDRESS --days N --key NAME)",
                  ).join("\n")}
                />
              </Disclosure>
            </div>
          </PageSection>
        )}

        <Disclosure summary="Also on the command line">
          <CommandNote>
            a classic multisig treasury (<code>carried treasury create classic</code>) and a smart
            treasury with <code>ed25519:</code> signers (<code>carried treasury create smart</code>
            ).
          </CommandNote>
        </Disclosure>
      </section>
    </Page>
  );
}
