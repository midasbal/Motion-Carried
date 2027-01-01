import {
  type CreateOutcome,
  checkTypedId,
  recognise,
  rentLines,
  ruleSummary,
  uniqueFindings,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { useEffect, useRef, useState } from "react";
import { neededLine } from "../data/approve.js";
import {
  createRefusal,
  draftRemoval,
  newCreator,
  postRemoval,
  promptLine,
  proposerOf,
  type ShownStep,
} from "../data/create.js";
import {
  lookForCreation,
  type ResumeLook,
  runResume,
  unfinishedRecords,
} from "../data/create-resume.js";
import { browserListStore, type CreationRecord, creationLine } from "../data/creation-record.js";
import { withDeadline } from "../data/deadline.js";
import { rememberedPasskeys } from "../data/passkey.js";
import { failureLines } from "../data/text.js";
import {
  Asks,
  BackLink,
  Button,
  ButtonLink,
  Checkbox,
  Confirmation,
  ConfirmStep,
  Disclosure,
  EmptyState,
  FieldHelp,
  KeyValue,
  Notice,
  Page,
  PageHead,
  PageSection,
  Steps,
  TextField,
  Timeline,
  useToast,
} from "../design/kit/index.js";
import { Link, useNavigationHold } from "../router.js";
import { loadKit } from "./kit.js";
import { keyed, Screen, StillNeeded } from "./parts.js";
import type { PageProps } from "./props.js";
import { StillWaiting } from "./waiting.js";

const noStore = { getItem: () => null, setItem: () => undefined };
const explorer = (tx: string): string => `https://stellar.expert/explorer/testnet/tx/${tx}`;

type Phase = "idle" | "looking" | "looked" | "working" | "done" | "stopped";

/** The route of finishing a treasury: the same words as making one, from where it stopped. */
const ROUTE = [
  { label: "Choose the treasury" },
  { label: "Read what is done" },
  { label: "Finish the treasury" },
  { label: "Fund it" },
] as const;

/** What to say for an address that is not one this page can finish, in its own words. */
function notATreasury(typed: string, hasRecords: boolean): string {
  const named = recognise(typed);
  if (named.kind === "treasury" && named.classic) {
    return "That is a classic account. Only a smart treasury is made in steps that can be finished here: its address starts with C and has 56 letters and digits.";
  }
  return `That is not a smart treasury's address. It starts with C and has 56 letters and digits. Check what you typed${hasRecords ? ", or choose one of the creations above" : ""}.`;
}

/**
 * Finish a creation that was left part way: a reload, a closed tab, another day. The chain says
 * how far it got, never this browser's memory; the same setup code as a fresh creation carries it
 * on, with a new paying key that is made and funded only after the person confirms.
 */
export function CreateResumePage({ app, params }: PageProps) {
  const store = browserListStore() ?? noStore;
  const host = window.location.hostname;
  const held = rememberedPasskeys(store, host);
  const refusal = createRefusal(app);
  const toast = useToast();
  const [address, setAddress] = useState(params.address ?? "");
  const [phase, setPhase] = useState<Phase>("idle");
  const [look, setLook] = useState<ResumeLook | undefined>();
  const [message, setMessage] = useState("");
  const [typed, setTyped] = useState("");
  const [yes, setYes] = useState(false);
  const [steps, setSteps] = useState<ShownStep[]>([]);
  const [promptText, setPromptText] = useState("");
  const [stopped, setStopped] = useState("");
  const [outcome, setOutcome] = useState<CreateOutcome | undefined>();
  const [removal, setRemoval] = useState<{ text: string; id?: string } | undefined>();
  const [records] = useState<CreationRecord[]>(() => unfinishedRecords(store, app.network.name));
  // A stand-in payer for reading the plan: never funded, never used. The real key is made on confirm.
  const standIn = useRef<Keypair | undefined>(undefined);
  const progress = useRef<HTMLDivElement>(null);

  const leaving = phase === "working";
  useNavigationHold(
    leaving,
    "A creation is being finished in this tab. If you leave this page it goes on with nothing on screen: a passkey prompt can appear with no explanation.",
  );
  useEffect(() => {
    if (!leaving) return;
    const guard = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [leaving]);

  const lastLook = useRef<{ address?: string; record?: CreationRecord }>({});
  const call = useRef(0);

  function awayFromProgress(): boolean {
    if (document.hidden) return true;
    const box = progress.current?.getBoundingClientRect();
    return box === undefined || box.bottom < 0 || box.top > window.innerHeight;
  }

  async function lookAt(target: { address?: string; record?: CreationRecord }): Promise<void> {
    const mine = ++call.current;
    lastLook.current = target;
    setPhase("looking");
    setMessage("");
    setLook(undefined);
    setTyped("");
    setYes(false);
    setOutcome(undefined);
    setRemoval(undefined);
    try {
      standIn.current ??= newCreator();
      const creator = standIn.current;
      const found = await withDeadline("the chain", () =>
        lookForCreation(app, store, held, creator, target),
      );
      if (mine !== call.current) return;
      setLook(found);
      setPhase("looked");
    } catch (e) {
      if (mine !== call.current) return;
      setMessage(failureLines(e));
      setPhase("idle");
    }
  }

  /** Look at the typed address; one that is not a smart treasury's says so, in the right words. */
  function lookAtTyped(): void {
    const text = address.trim();
    const named = recognise(text);
    if (named.kind === "treasury" && !named.classic) {
      void lookAt({ address: named.address });
      return;
    }
    call.current += 1;
    setMessage("");
    setOutcome(undefined);
    setRemoval(undefined);
    setLook({ kind: "cannot", text: notATreasury(text, records.length > 0) });
    setPhase("looked");
  }

  async function finish(found: Extract<ResumeLook, { kind: "unfinished" }>): Promise<void> {
    setPhase("working");
    setMessage("");
    setSteps([]);
    setStopped("");
    setPromptText("");
    // The paying key is made here, after the person confirmed, and is gone with the page.
    const key = Keypair.random();
    let kit: Awaited<ReturnType<typeof loadKit>>;
    try {
      kit = await loadKit(app);
    } catch (e) {
      // Nothing was funded or sent: the page is as it was and the button works again.
      setMessage(
        `The signing code could not be loaded (${failureLines(e)}). Nothing was sent or funded. Check the connection and press the button again.`,
      );
      setPhase("looked");
      return;
    }
    let ended: Awaited<ReturnType<typeof runResume>>;
    try {
      ended = await runResume(app, found, held, key, kit, {
        onStep: (s) => setSteps((rows) => [...rows, s]),
        onPrompt: (info) => setPromptText(promptLine(info)),
        store,
      });
    } catch (e) {
      setPromptText("");
      setMessage(
        `The creation stopped unexpectedly (${failureLines(e)}). Read the chain again with Look at Stellar to see what is done and what is left.`,
      );
      setPhase("stopped");
      stoppedToast();
      return;
    }
    setPromptText("");
    if (ended.outcome) {
      setOutcome(ended.outcome);
      setPhase("done");
      if (awayFromProgress()) {
        toast({
          tone: ended.outcome.result.bootstrapRemoved ? "success" : "warning",
          title: ended.outcome.result.bootstrapRemoved
            ? "Your treasury is finished"
            : "The treasury is made but not finished",
          text: ended.outcome.result.bootstrapRemoved
            ? "Next: fund it on its page."
            : "Do not fund it yet: setup rule 0 is still in place.",
        });
      }
    } else {
      setStopped(ended.stopped ?? "");
      setMessage(ended.error ?? "The creation stopped.");
      setPhase("stopped");
      stoppedToast();
    }
  }

  function stoppedToast(): void {
    toast({
      tone: "error",
      stay: true,
      title: "Creation stopped",
      text: "Nothing more was sent. Press Look at Stellar to see what is done and what is left.",
    });
  }

  async function postRemovalProposal(
    found: Extract<ResumeLook, { kind: "unfinished" }>,
  ): Promise<void> {
    const proposer = proposerOf(found.plan);
    if (!proposer) return;
    setMessage("");
    try {
      const draft = await draftRemoval(app, found.account, proposer);
      setRemoval({ text: draft.removal.text });
      const { passkeyKit } = await import("../signers/kits.js");
      const posted = await postRemoval(app, draft, proposer, passkeyKit(app.network));
      setRemoval({ text: draft.removal.text, id: posted.id });
    } catch (e) {
      setMessage(failureLines(e));
    }
  }

  const unfinished = look?.kind === "unfinished" ? look : undefined;
  const mustRemove =
    unfinished?.state.holder === "creator" && unfinished.summary.blocked === undefined;
  const canGo =
    unfinished !== undefined &&
    unfinished.summary.blocked === undefined &&
    !mustRemove &&
    checkTypedId({ token: unfinished.token }, typed) &&
    yes &&
    phase === "looked";
  const result = outcome?.result;
  const done = result?.bootstrapRemoved === true;

  // The treasury this page is about, once it is known: the way back, and the fund step.
  const known =
    unfinished?.account ??
    (look?.kind === "finished" ? look.account : undefined) ??
    (params.address !== undefined && recognise(params.address).kind === "treasury"
      ? params.address
      : undefined);

  let current = 0;
  if (phase === "looking") current = 1;
  if (phase === "looked" && look !== undefined && look.kind !== "cannot") current = 2;
  if (phase === "working") current = 2;
  if (done || (look?.kind === "finished" && phase === "looked")) current = 3;
  const failed = phase === "stopped" || (result !== undefined && !done);

  const head = (
    <PageHead
      back={known !== undefined ? <BackLink address={known} /> : undefined}
      label="Make your own treasury"
      title="Finish a treasury you started"
      lead="What this browser began and Stellar shows, and the steps left."
      status="Test network"
      tone="info"
    />
  );

  if (refusal) {
    return (
      <Page head={head} state="unavailable">
        <Notice tone="error" title="A treasury cannot be finished here">
          {refusal}
        </Notice>
      </Page>
    );
  }

  const busy = phase === "looking" || phase === "working";
  const noPlanMessage =
    message !== "" && unfinished === undefined && phase !== "working" && phase !== "stopped";

  return (
    <Page head={head} state="ready">
      <section data-testid="resume" data-state={phase} className="pg-stack">
        <div ref={progress}>
          <Steps
            steps={ROUTE}
            current={current}
            failed={failed}
            list
            label="Finishing a treasury"
            testId="resume-progress"
          />
        </div>
        <PageSection
          title="Choose the treasury"
          lead="A treasury whose creation stopped part way (the page was reloaded or closed, a step failed) still exists on Stellar with its setup rule 0 and holds no funds. The plan comes from this browser's public record of the creation, so it must be the browser that began it."
          id="resume-choose"
        >
          {records.length > 0 ? (
            <div data-testid="resume-records">
              <h3>Begun in this browser and not finished</h3>
              <ul>
                {records.map((r) => (
                  <li key={`${r.token}:${r.startedAt}`} data-testid="resume-record">
                    {creationLine(r)}{" "}
                    {r.account !== undefined && r.form !== undefined ? (
                      <Button
                        press="line"
                        size="s"
                        data-testid="resume-look-record"
                        disabled={busy}
                        onClick={() => void lookAt({ record: r })}
                      >
                        {phase === "looking" ? "Reading Stellar..." : "Look at Stellar"}
                      </Button>
                    ) : (
                      "This record cannot be looked at: it has no account or no plan kept."
                    )}
                  </li>
                ))}
              </ul>
              <FieldHelp>
                <Asks asks={["read"]} /> Reads what Stellar shows for this treasury. Nothing is
                sent.
              </FieldHelp>
            </div>
          ) : (
            <EmptyState
              title="No unfinished treasury in this browser"
              action={
                <ButtonLink href="/create" press="line" size="s">
                  Make your own treasury
                </ButtonLink>
              }
            >
              A creation is finished from the browser that began it. If you know the address of one
              made elsewhere, type it below.
            </EmptyState>
          )}
          <TextField
            label="Or type the treasury's address"
            name="address"
            data-testid="resume-address"
            placeholder="C..."
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            after={
              <FieldHelp>Reads what Stellar shows for this address. Nothing is sent.</FieldHelp>
            }
          />
          <div>
            <Button
              press="line"
              data-testid="resume-look"
              disabled={busy || address.trim() === ""}
              onClick={lookAtTyped}
            >
              {phase === "looking" ? "Reading Stellar..." : "Look at Stellar"}
            </Button>
          </div>
          {!busy && address.trim() === "" && (
            <StillNeeded text={neededLine(["the treasury's address typed in the box above"])} />
          )}
          {phase === "looking" && (
            <Notice tone="info" busy title="Reading the treasury from Stellar">
              Nothing is sent.
            </Notice>
          )}
          <StillWaiting
            active={phase === "looking"}
            what="the chain to read this creation"
            onRetry={() => void lookAt(lastLook.current)}
          />
          {look?.kind === "cannot" && (
            <Notice tone="error" title="This cannot be finished from here" testId="resume-cannot">
              {look.text}
            </Notice>
          )}
          {look?.kind === "finished" && (
            <Confirmation
              tone="success"
              title="This treasury is already finished"
              testId="resume-finished"
              next={<Link href={`/treasury/${look.account}`}>Open the treasury</Link>}
            >
              No setup rule 0 is left and its rules are as planned.
            </Confirmation>
          )}
          {/* Said here while nothing is chosen yet; once a plan is shown, beside its own buttons. */}
          {noPlanMessage && (
            <Notice tone="error" title="Reading Stellar did not work" testId="resume-message">
              {message.split("\n").map((line) => (
                <p key={line}>{line}</p>
              ))}
            </Notice>
          )}
        </PageSection>

        {unfinished && (
          <PageSection
            title={
              unfinished.state.left.length === 0 && unfinished.state.holder === "creator"
                ? "Waiting for your governance signers"
                : "What is done and what is left"
            }
            id="resume-plan-section"
          >
            <div data-testid="resume-plan" data-state={unfinished.state.holder}>
              <KeyValue items={[{ key: "Account", value: unfinished.account }]} />
              <ul data-testid="resume-lines">
                {keyed(unfinished.summary.lines).map(({ key, line }) => (
                  <li key={key}>{line}</li>
                ))}
              </ul>
              <Disclosure summary="The whole plan, line by line">
                <Screen testid="resume-text" text={unfinished.text} />
              </Disclosure>
              {unfinished.summary.blocked && (
                <Notice tone="warning" title="It cannot go on yet" testId="resume-blocked">
                  {unfinished.summary.blocked}
                </Notice>
              )}
              {mustRemove &&
                (proposerOf(unfinished.plan) ? (
                  <div>
                    <FieldHelp>
                      <Asks asks={["passkey"]} /> Asks your passkey to sign a proposal that removes
                      setup rule 0 and posts it to the pool. Nothing changes until your governance
                      signers approve it.
                    </FieldHelp>
                    <Button
                      data-testid="resume-remove-rule"
                      onClick={() => void postRemovalProposal(unfinished)}
                    >
                      Propose removing rule 0 as the passkey held here
                    </Button>
                  </div>
                ) : (
                  <Notice
                    tone="info"
                    title="A governance signer finishes this"
                    testId="resume-no-proposer"
                  >
                    No signer's passkey is held in this browser, so this page cannot post the
                    proposal: a governance signer removes rule 0 from the browser that holds their
                    passkey.
                  </Notice>
                ))}
              {removal && (
                <div data-testid="resume-removal">
                  <Screen text={removal.text} />
                  {removal.id && (
                    <Confirmation
                      tone="success"
                      title="Proposed"
                      next={
                        <Link href={`/proposal/${removal.id}`} data-testid="resume-removal-link">
                          Signers approve it on its page
                        </Link>
                      }
                    />
                  )}
                </div>
              )}
              {!mustRemove && unfinished.summary.blocked === undefined && (
                <>
                  <ConfirmStep
                    title="Finish the treasury"
                    asks={["faucet", "passkey", "chain"]}
                    undo="Each step that lands cannot be undone, but the treasury holds nothing until you fund it. If the tab closes, come back to this page to go on."
                    action={
                      <Button
                        data-testid="resume-go"
                        disabled={!canGo}
                        onClick={() => void finish(unfinished)}
                      >
                        {phase === "working" ? "Finishing the treasury..." : "Finish the treasury"}
                      </Button>
                    }
                  >
                    <TextField
                      label={`Type the code, ${unfinished.token}, to finish it`}
                      name="typed-code"
                      data-testid="resume-typed"
                      value={typed}
                      disabled={phase === "working"}
                      onChange={(e) => setTyped(e.target.value)}
                    />
                    <Checkbox
                      label="I have read what is done and what is left, and finish the treasury"
                      name="yes"
                      data-testid="resume-yes"
                      checked={yes}
                      disabled={phase === "working"}
                      onChange={(e) => setYes(e.target.checked)}
                    />
                  </ConfirmStep>
                  {phase === "looked" && (
                    <StillNeeded
                      text={neededLine([
                        ...(checkTypedId({ token: unfinished.token }, typed)
                          ? []
                          : [`the code ${unfinished.token} typed in the box`]),
                        ...(yes ? [] : ["the box ticked that says you have read what is left"]),
                      ])}
                    />
                  )}
                </>
              )}
              {message !== "" && phase !== "working" && phase !== "stopped" && (
                <Notice tone="error" title="This did not work" testId="resume-message">
                  {message.split("\n").map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </Notice>
              )}
            </div>
          </PageSection>
        )}

        {(phase === "working" || steps.length > 0 || phase === "stopped") && (
          <PageSection title="What is happening" id="resume-progress-section">
            {phase === "working" && (
              <Notice tone="info" busy title="Finishing the treasury" testId="resume-prompt-line">
                {promptText === "" ? "Working: no passkey prompt is open." : promptText}
              </Notice>
            )}
            {steps.length > 0 && (
              <div data-testid="resume-steps">
                <Timeline
                  label="Transactions of this creation, in order"
                  items={steps.map((s, n) => ({
                    id: `${n}:${s.step}`,
                    at: `Step ${n + 1}`,
                    tone: "success" as const,
                    title: (
                      <span data-testid="resume-step">
                        {s.step}
                        {s.txHash && (
                          <>
                            {" "}
                            <a href={explorer(s.txHash)} target="_blank" rel="noreferrer noopener">
                              {s.txHash.slice(0, 12)}
                            </a>
                          </>
                        )}
                      </span>
                    ),
                  }))}
                />
              </div>
            )}
            {phase === "stopped" && (
              <Notice tone="error" title="The creation stopped" testId="resume-message">
                {message.split("\n").map((line) => (
                  <p key={line}>{line}</p>
                ))}
                <p>Nothing more was sent. Press Look at Stellar again to see what is left.</p>
              </Notice>
            )}
            {phase === "stopped" && stopped && <Screen testid="resume-stopped" text={stopped} />}
          </PageSection>
        )}

        {outcome && result && unfinished && (
          <PageSection
            title={done ? "Your treasury is finished" : "Made, but not finished"}
            id="resume-result-section"
          >
            <div data-testid="resume-result" data-state={done ? "finished" : "not-finished"}>
              <KeyValue
                items={[
                  {
                    key: "Account",
                    value: <span data-testid="resume-account">{result.account}</span>,
                  },
                ]}
              />
              {done ? (
                <Confirmation
                  tone="success"
                  title="Your treasury is finished and safe to fund"
                  next="fund it with free test coins on its page."
                  action={
                    <ButtonLink
                      href={`/treasury/${result.account}`}
                      data-testid="resume-treasury-link"
                    >
                      Open the treasury
                    </ButtonLink>
                  }
                />
              ) : (
                <Notice tone="warning" title="Do not fund it yet">
                  Setup rule 0 is still in place until your governance signers remove it.{" "}
                  <Link href={`/treasury/${result.account}`} data-testid="resume-treasury-link">
                    Open the treasury
                  </Link>
                </Notice>
              )}
              <Disclosure summary="What was made: the rules, the checks and the rent">
                <Screen
                  testid="resume-rules"
                  text={ruleSummary(result.rules, unfinished.plan, result.account).join("\n")}
                />
                <Screen
                  testid="resume-linter"
                  text={
                    uniqueFindings(result).length === 0
                      ? "Checks: nothing found."
                      : uniqueFindings(result)
                          .map((f) => `${f.severity.toLowerCase()}: ${f.message}`)
                          .join("\n")
                  }
                />
                <Screen
                  testid="resume-rent"
                  text={rentLines(
                    outcome.rent,
                    result.account,
                    unfinished.plan.input.extendDays,
                    "the extend step of the command line (carried extend ADDRESS --days N --key NAME)",
                  ).join("\n")}
                />
              </Disclosure>
            </div>
          </PageSection>
        )}
      </section>
    </Page>
  );
}
