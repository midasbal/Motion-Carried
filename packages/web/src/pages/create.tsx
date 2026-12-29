import {
  type CreateOutcome,
  checkTypedId,
  handoverInstructions,
  type PreparedCreate,
  passkeyLabel,
  rentLines,
  ruleSummary,
  setupApprovalsSentence,
  uniqueFindings,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { useEffect, useRef, useState } from "react";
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
  noteGuide,
} from "../data/guide.js";
import { type RegisteredLine, registerPasskeyLine, rememberedPasskeys } from "../data/passkey.js";
import { linesOf } from "../data/signing.js";
import { failureLines } from "../data/text.js";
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
  "If this page closes before it says the treasury is finished: the account already exists from the first step and holds no funds. Until the last step it still has the setup rule 0, held by your governance signers at the governance threshold, so it is no weaker than the finished treasury, but it is not finished: do not fund it. The key that pays for this creation is lost with the page, but the creation can be finished later: open Finish a creation in the browser that began it, and the chain shows what is done and what is left. That page makes a new paying key for the rest.";
const CLOSED_HANDOVER =
  "If this page closes before the team removes rule 0: the key that pays for this creation holds rule 0 alone and is lost with the page, so nobody can use rule 0 after that, but the treasury is NOT SAFE TO FUND until the team's governance signers remove it with a proposal. This page can post that proposal while it is open if a signer's passkey is held in this browser.";

type Phase = "idle" | "planning" | "ready" | "creating" | "done" | "stopped";

export function CreatePage({ app }: PageProps) {
  const store = browserStore() ?? noStore;
  const host = window.location.hostname;
  const guide = useGuide();
  // The guided route suggests a limit and leaves the thresholds at their defaults; a creation reached
  // any other way starts from an empty form.
  const guided = guide.record?.active === true && guide.record.mode === "own";
  const [held, setHeld] = useState<RegisteredLine[]>(() => rememberedPasskeys(store, host));
  const [form, setForm] = useState<CreateForm>({
    name: "",
    signers: "",
    limit: guided ? GUIDE_LIMIT : "",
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
  const [message, setMessage] = useState("");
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
  const [funding, setFunding] = useState(false);
  const [removal, setRemoval] = useState<{ text: string; id?: string } | undefined>();
  // The paying key lives only here: in memory, made when the plan is first checked, never saved.
  const creator = useRef<Keypair | undefined>(undefined);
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

  function edit<K extends keyof CreateForm>(key: K, value: CreateForm[K]): void {
    // The plan being made is the one that was checked: nothing is edited while it is created.
    if (phase === "creating") return;
    setForm((f) => ({ ...f, [key]: value }));
    setPrepared(undefined);
    setTyped("");
    setYes(false);
    setMessage("");
    if (phase === "ready" || phase === "planning") setPhase("idle");
  }

  async function addPasskey(): Promise<void> {
    setMessage("");
    try {
      const { passkeyMaker } = await import("../signers/kits.js");
      const made = await registerPasskeyLine(app, passkeyMaker(app.network), store, passkeyName);
      setHeld((rows) => [...rows, made]);
      edit("signers", `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}${made.line}`);
      setPasskeyName("");
    } catch (e) {
      setMessage(failureLines(e));
    }
  }

  const [making, setMaking] = useState(false);

  /** The guide's one press: three passkeys with their names, each a prompt of the device, added as signers. */
  async function makeThreePasskeys(): Promise<void> {
    setMessage("");
    setMaking(true);
    const made: RegisteredLine[] = [];
    try {
      const { passkeyMaker } = await import("../signers/kits.js");
      for (const name of GUIDE_PASSKEY_NAMES) {
        made.push(await registerPasskeyLine(app, passkeyMaker(app.network), store, name));
      }
    } catch (e) {
      setMessage(
        `${failureLines(e)}\n${made.length === 0 ? "No passkey was made." : `${made.length} of ${GUIDE_PASSKEY_NAMES.length} passkeys were made and are added below.`} Press the button again to make the rest.`,
      );
    }
    if (made.length > 0) {
      setHeld((rows) => [...rows, ...made]);
      edit(
        "signers",
        `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}${made.map((m) => m.line).join("\n")}`,
      );
    }
    setMaking(false);
  }

  async function addWallet(): Promise<void> {
    setMessage("");
    try {
      const { varialKit } = await import("../signers/kits.js");
      const address = await varialKit(app.network).connect();
      edit(
        "signers",
        `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}delegated:${address}`,
      );
    } catch (e) {
      setMessage(failureLines(e));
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
    setRemoval(none.removal);
    setPromptText(none.promptText);
    setRecordLost(none.recordLost);
  }

  async function check(): Promise<void> {
    if (phase === "creating") return;
    const mine = ++call.current;
    setPhase("planning");
    setCheckFailed(false);
    setMessage("");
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
      setMessage(failureLines(e));
      setCheckFailed(true);
      setPhase("idle");
    }
  }

  async function create(p: PreparedCreate): Promise<void> {
    const key = creator.current;
    if (!key) return;
    setPhase("creating");
    setMessage("");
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
      setMessage(
        `The signing code could not be loaded (${failureLines(e)}). Nothing was created and nothing was funded. Check the connection and press Create the treasury again.`,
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
      setMessage(
        `The creation stopped unexpectedly (${failureLines(e)}). The chain shows how far it got: open Finish a creation that was left part way to see what is done and what is left.`,
      );
      setPhase("stopped");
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
    } else {
      setStopped(ended.stopped ?? "");
      setMessage(ended.error ?? "The creation stopped.");
      setPhase("stopped");
    }
  }

  async function fund(account: string): Promise<void> {
    if (funding) return;
    setMessage("");
    setFunding(true);
    try {
      const made = await fundTreasury(app, account);
      setFunded(made.text);
      addGuideTransactions(browserStore(), app.network.name, made.transactions, app.now());
      announceGuide();
    } catch (e) {
      setMessage(failureLines(e));
    } finally {
      setFunding(false);
    }
  }

  async function postRemovalProposal(p: PreparedCreate, account: string): Promise<void> {
    const proposer = proposerOf(p.plan);
    if (!proposer) return;
    setMessage("");
    try {
      const draft = await draftRemoval(app, account, proposer);
      setRemoval({ text: draft.removal.text });
      const { passkeyKit } = await import("../signers/kits.js");
      const posted = await postRemoval(app, draft, proposer, passkeyKit(app.network));
      setRemoval({ text: draft.removal.text, id: posted.id });
    } catch (e) {
      setMessage(failureLines(e));
    }
  }

  const typedOk = prepared !== undefined && checkTypedId({ token: prepared.plan.token }, typed);
  const canCreate =
    prepared !== undefined && prepared.short === undefined && typedOk && yes && phase === "ready";
  const result = outcome?.result;
  const complete = result?.bootstrapRemoved === true;
  const proposer = prepared ? proposerOf(prepared.plan) : undefined;

  return (
    <main data-state={refusal ? "unavailable" : "ready"}>
      <h1>Create a treasury</h1>
      {refusal && <p role="alert">{refusal}</p>}
      {prices?.kind === "warning" && (
        <p role="alert" data-testid="create-price-warning">
          {prices.text}
        </p>
      )}
      {prices?.kind === "unreadable" && (
        <p data-testid="create-price-unreadable">
          The network's fees could not be read just now. The plan shows the cost before anything is
          sent.
        </p>
      )}
      {!refusal && (
        <section data-testid="create" data-state={phase}>
          <p>
            This page makes a smart treasury from the safe template, with the code the command line
            runs: the same plan, the same findings, the same typed code, the same steps. The account
            that pays for it is a key made in this page for this creation only: it lives in memory,
            is never one of your team's signers, is never saved, and is funded from the test
            network's faucet only after you have typed the plan's code and confirmed. When the plan
            says HANDOVER, that key alone holds the setup rule 0 until your governance signers
            remove it, and the plan says so. Test network only.
          </p>
          <p>
            <Link href="/create/resume" data-testid="create-resume-link">
              Finish a creation that was left part way
            </Link>{" "}
            (a reload, a closed tab, another day: the chain shows what is done and what is left).
          </p>
          <p data-testid="guide-twin-offer">
            {canMakePasskeys() ? (
              "No passkey on this device? "
            ) : (
              <strong>This browser offers no passkeys. </strong>
            )}
            <Link href="/" onClick={() => guide.start("twin")} data-testid="guide-twin-start">
              Walk the same route on the reference treasury.
            </Link>
          </p>
          <CommandNote>
            a classic multisig treasury (<code>carried treasury create classic</code>) and a smart
            treasury with <code>ed25519:</code> signers (<code>carried treasury create smart</code>
            ).
          </CommandNote>
          <fieldset
            data-testid="create-form"
            disabled={phase === "creating"}
            style={{ border: 0, margin: 0, padding: 0 }}
          >
            <h2>Signers</h2>
            <p>
              One per line: a passkey line from the passkey page, or <code>delegated:G...</code> for
              a wallet. A treasury with <code>ed25519:G...</code> keys is made with the command line
              (<code>npm run carried -- treasury create smart</code>). Four signers with one kept as
              a backup is the default; with three, the plan warns you. A passkey registered here can
              approve here.
            </p>
            {guided && (
              <p data-testid="guide-passkeys">
                <button
                  type="button"
                  data-testid="guide-make-passkeys"
                  disabled={making || !canMakePasskeys()}
                  onClick={() => void makeThreePasskeys()}
                >
                  {making
                    ? "Making passkeys..."
                    : "Make 3 passkeys on this device (3 passkey prompts)"}
                </button>{" "}
                <small>
                  {canMakePasskeys()
                    ? 'Named "laptop one", "laptop two" and "laptop three", added below as your signers.'
                    : "Off: this browser offers no passkeys. Walk the route on the reference treasury instead (above)."}
                </small>
              </p>
            )}
            <p>
              <textarea
                name="signers"
                data-testid="create-signers"
                rows={6}
                cols={100}
                spellCheck={false}
                value={form.signers}
                onChange={(e) => edit("signers", e.target.value)}
              />
            </p>
            <p>
              <label>
                Name of a new passkey{" "}
                <input
                  name="passkey-name"
                  data-testid="create-passkey-name"
                  type="text"
                  autoComplete="off"
                  value={passkeyName}
                  onChange={(e) => setPasskeyName(e.target.value)}
                />
              </label>{" "}
              <button
                type="button"
                data-testid="create-add-passkey"
                onClick={() => void addPasskey()}
              >
                Register a passkey here and add it as a signer
              </button>{" "}
              <button
                type="button"
                data-testid="create-add-wallet"
                onClick={() => void addWallet()}
              >
                Add my wallet as a signer
              </button>
            </p>
            <p>
              <WalletCaveat />
            </p>
            {held.length > 0 && (
              <ul data-testid="create-held">
                {held.map((h) => (
                  <li key={h.line}>
                    {h.name}: {passkeyLabel(h.fingerprint)} (check {h.check}){" "}
                    <button
                      type="button"
                      disabled={form.signers.includes(h.line)}
                      onClick={() =>
                        edit(
                          "signers",
                          `${form.signers.trim()}${form.signers.trim() ? "\n" : ""}${h.line}`,
                        )
                      }
                    >
                      Add as a signer
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <h2>Payouts</h2>
            <p data-testid="create-tokens-say">
              {(form.token ?? "").trim() === ""
                ? "This treasury will pay XLM only: a payout of any other token is refused by the rules until a governance proposal adds a rule for it. You can add one more token below now."
                : "This treasury will pay XLM and the token named below, each with its own limit. A payout of any other token is refused by the rules until a governance proposal adds a rule for it."}
            </p>
            <p>
              <label>
                Name (optional, your own label){" "}
                <input
                  name="name"
                  type="text"
                  autoComplete="off"
                  value={form.name}
                  onChange={(e) => edit("name", e.target.value)}
                />
              </label>
            </p>
            <p>
              <label>
                Most XLM a payout rule lets through{" "}
                <input
                  name="limit"
                  data-testid="create-limit"
                  type="text"
                  autoComplete="off"
                  value={form.limit}
                  disabled={form.noLimit}
                  onChange={(e) => edit("limit", e.target.value)}
                />
              </label>{" "}
              <label>
                per{" "}
                <select
                  name="period"
                  value={form.period}
                  onChange={(e) => edit("period", e.target.value as CreateForm["period"])}
                >
                  <option value="day">day</option>
                  <option value="week">week</option>
                </select>
              </label>{" "}
              <label>
                <input
                  name="no-limit"
                  type="checkbox"
                  checked={form.noLimit}
                  onChange={(e) => edit("noLimit", e.target.checked)}
                />{" "}
                no limit
              </label>
              {guided && (
                <>
                  {" "}
                  <small data-testid="guide-limit-note">
                    Suggested: {GUIDE_LIMIT} XLM a day, filled in. The approval thresholds below are
                    left empty on purpose: the default for your signers applies, and the plan shows
                    it.
                  </small>
                </>
              )}
            </p>
            <p>
              <label>
                Second token to pay, optional (a token contract address, or CODE:ISSUER){" "}
                <input
                  name="token"
                  data-testid="create-token"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  size={58}
                  value={form.token ?? ""}
                  onChange={(e) => edit("token", e.target.value)}
                />
              </label>
            </p>
            {(form.token ?? "").trim() !== "" && (
              <p>
                <label>
                  Most of the second token a payout rule lets through, in its own units (the period
                  is the one above){" "}
                  <input
                    name="token-limit"
                    data-testid="create-token-limit"
                    type="text"
                    autoComplete="off"
                    value={form.tokenLimit ?? ""}
                    disabled={form.tokenNoLimit ?? false}
                    onChange={(e) => edit("tokenLimit", e.target.value)}
                  />
                </label>{" "}
                <label>
                  <input
                    name="token-no-limit"
                    type="checkbox"
                    checked={form.tokenNoLimit ?? false}
                    onChange={(e) => edit("tokenNoLimit", e.target.checked)}
                  />{" "}
                  no limit
                </label>
              </p>
            )}
            <p>
              <label>
                Approvals governance needs (empty: the default for the signers){" "}
                <input
                  name="governance"
                  data-testid="create-governance"
                  type="text"
                  size={4}
                  value={form.governance}
                  onChange={(e) => edit("governance", e.target.value)}
                />
              </label>{" "}
              <label>
                Approvals a payout needs (empty: the default){" "}
                <input
                  name="payout"
                  data-testid="create-payout"
                  type="text"
                  size={4}
                  value={form.payout}
                  onChange={(e) => edit("payout", e.target.value)}
                />
              </label>
            </p>
            <p>
              <button
                type="button"
                data-testid="create-check"
                disabled={
                  phase === "planning" || phase === "creating" || form.signers.trim() === ""
                }
                onClick={() => void check()}
              >
                Check the plan
              </button>
            </p>
            {phase !== "planning" && phase !== "creating" && form.signers.trim() === "" && (
              <StillNeeded
                text={neededLine(["at least one signer: a passkey made above, or a signer line"])}
              />
            )}
          </fieldset>
          <StillWaiting
            active={phase === "planning"}
            what="the Soroban RPC to price the plan (nothing is funded or sent while it is checked)"
            onRetry={() => void check()}
          />
          {phase === "idle" && checkFailed && message !== "" && form.signers.trim() !== "" && (
            <p>
              <Retry onRetry={() => void check()} />
            </p>
          )}
          {prepared && (
            <div data-testid="create-plan" data-state={prepared.plan.mode}>
              <Screen testid="create-plan-text" text={prepared.text} />
              {prepared.short && <p role="alert">{prepared.short}</p>}
              <p data-testid="create-prompts">{setupApprovalsSentence(prepared.plan)}</p>
              <p data-testid="create-closed">
                {prepared.plan.mode === "full" ? CLOSED_FULL : CLOSED_HANDOVER}
              </p>
              <p>
                <label>
                  Type the plan's code, {prepared.plan.token}, to create it{" "}
                  <input
                    name="typed-code"
                    data-testid="create-typed"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={typed}
                    disabled={phase === "creating"}
                    onChange={(e) => setTyped(e.target.value)}
                  />
                </label>
              </p>
              <p>
                <label>
                  <input
                    name="yes"
                    data-testid="create-yes"
                    type="checkbox"
                    checked={yes}
                    disabled={phase === "creating"}
                    onChange={(e) => setYes(e.target.checked)}
                  />{" "}
                  I have read the plan and what happens if this page closes, and create the treasury
                </label>
              </p>
              <p>
                <button
                  type="button"
                  data-testid="create-go"
                  disabled={!canCreate}
                  onClick={() => void create(prepared)}
                >
                  {createButtonLabel(prepared.plan)}
                </button>
              </p>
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
            </div>
          )}
          {phase === "creating" && (
            <p data-testid="create-prompt-line" role="status">
              {promptText === "" ? "Working: no passkey prompt is open." : promptText}
            </p>
          )}
          {recordLost && (
            <p role="alert" data-testid="create-record-lost">
              This browser could not keep the public record of this creation (its storage is
              unavailable). Copy the account address from the first step before you close this page.
            </p>
          )}
          {steps.length > 0 && (
            <div data-testid="create-steps">
              <h2>Steps</h2>
              <ol>
                {steps.map((s, n) => (
                  // A step is shown once and never reordered, so its place in the list names it.
                  // biome-ignore lint/suspicious/noArrayIndexKey: a log that only grows at its end
                  <li key={`${n}:${s.step}`} data-testid="create-step">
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
                  </li>
                ))}
              </ol>
            </div>
          )}
          {phase === "stopped" && stopped && <Screen testid="create-stopped" text={stopped} />}
          {outcome && result && prepared && (
            <div data-testid="create-result" data-state={complete ? "finished" : "not-finished"}>
              <h2>
                {complete ? "Treasury created" : "Treasury created, NOT FINISHED"}:{" "}
                <span data-testid="create-account">{result.account}</span>
              </h2>
              <Screen
                testid="create-rules"
                text={ruleSummary(result.rules, prepared.plan, result.account).join("\n")}
              />
              <Screen
                testid="create-linter"
                text={
                  uniqueFindings(result).length === 0
                    ? "Linter: no findings."
                    : uniqueFindings(result)
                        .map((f) => `${f.severity.toUpperCase()} ${f.message}`)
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
              <p>
                {outcome.registered
                  ? "Books: registered with the pool; they open at zero from the creation transaction."
                  : "Books: NOT registered."}
              </p>
              {complete ? (
                <>
                  <p data-testid="create-safe">
                    Rule 0 is removed and no Default rule is left: the treasury is safe to fund.
                  </p>
                  <p>
                    <button
                      type="button"
                      data-testid="create-fund"
                      disabled={funding}
                      onClick={() => void fund(result.account)}
                    >
                      {funding ? "Asking the faucet..." : FUND_BUTTON_LABEL}
                    </button>{" "}
                    {funded}
                  </p>
                  <p>
                    <small data-testid="create-fund-note">{FUND_NOTE}</small>
                  </p>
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
                  <Screen
                    testid="create-handover"
                    text={handoverInstructions(
                      result.account,
                      result,
                      prepared.plan.input.name,
                      "web",
                    ).join("\n")}
                  />
                  {proposer ? (
                    <p>
                      <button
                        type="button"
                        data-testid="create-remove-rule"
                        onClick={() => void postRemovalProposal(prepared, result.account)}
                      >
                        Propose removing rule 0 as the passkey held here
                      </button>
                    </p>
                  ) : (
                    <p>
                      No signer's passkey is held in this browser, so this page cannot post the
                      proposal: a signer posts it with the command line shown above.
                    </p>
                  )}
                  {removal && (
                    <div data-testid="create-removal">
                      <Screen text={removal.text} />
                      {removal.id && (
                        <p>
                          Posted.{" "}
                          <Link href={`/proposal/${removal.id}`} data-testid="create-removal-link">
                            Signers approve it on its page
                          </Link>
                        </p>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          <pre data-testid="create-message" role={message ? "alert" : undefined}>
            {message}
          </pre>
          {kept.length > 0 && (
            <div data-testid="create-kept">
              <h2>Creations started in this browser</h2>

              <p>
                Kept here as public data only (the account, the plan's code, the last step); no key
                is ever kept.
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
        </section>
      )}
    </main>
  );
}
