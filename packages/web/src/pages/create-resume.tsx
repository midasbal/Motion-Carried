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
import { Link, useNavigationHold } from "../router.js";
import { loadKit } from "./kit.js";
import { keyed, Screen, StillNeeded } from "./parts.js";
import type { PageProps } from "./props.js";
import { StillWaiting } from "./waiting.js";

const noStore = { getItem: () => null, setItem: () => undefined };
const explorer = (tx: string): string => `https://stellar.expert/explorer/testnet/tx/${tx}`;

type Phase = "idle" | "looking" | "looked" | "working" | "done" | "stopped";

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

  function typedAddress(): { address?: string } {
    const named = recognise(address.trim());
    return named.kind === "treasury" && !named.classic ? { address: named.address } : {};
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
        `The creation stopped unexpectedly (${failureLines(e)}). Read the chain again with Look at the chain to see what is done and what is left.`,
      );
      setPhase("stopped");
      return;
    }
    setPromptText("");
    if (ended.outcome) {
      setOutcome(ended.outcome);
      setPhase("done");
    } else {
      setStopped(ended.stopped ?? "");
      setMessage(ended.error ?? "The creation stopped.");
      setPhase("stopped");
    }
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

  return (
    <main data-state={refusal ? "unavailable" : "ready"}>
      <h1>Finish a creation</h1>
      {refusal && <p role="alert">{refusal}</p>}
      {!refusal && (
        <section data-testid="resume" data-state={phase}>
          <p>
            A treasury whose creation stopped part way (the page was reloaded or closed, a step
            failed) still exists on the chain with its setup rule 0 and holds no funds. This page
            reads the chain to see how far it got, shows what is done and what is left, and carries
            on with the same steps a new creation takes. The plan comes from this browser's public
            record of the creation, so it must be the browser that began it. Test network only.
          </p>
          {records.length > 0 && (
            <div data-testid="resume-records">
              <h2>Creations begun in this browser that are not finished</h2>
              <ul>
                {records.map((r) => (
                  <li key={`${r.token}:${r.startedAt}`} data-testid="resume-record">
                    {creationLine(r)}{" "}
                    {r.account !== undefined && r.form !== undefined ? (
                      <button
                        type="button"
                        data-testid="resume-look-record"
                        disabled={phase === "looking" || phase === "working"}
                        onClick={() => void lookAt({ record: r })}
                      >
                        Look at the chain
                      </button>
                    ) : (
                      "This record cannot be looked at: it has no account or no plan kept."
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <h2>Or type the treasury's address</h2>
          <p>
            <label>
              Treasury address{" "}
              <input
                name="address"
                data-testid="resume-address"
                type="text"
                size={60}
                autoComplete="off"
                spellCheck={false}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </label>{" "}
            <button
              type="button"
              data-testid="resume-look"
              disabled={phase === "looking" || phase === "working" || address.trim() === ""}
              onClick={() => void lookAt(typedAddress())}
            >
              Look at the chain
            </button>
          </p>
          {phase !== "looking" && phase !== "working" && address.trim() === "" && (
            <StillNeeded text={neededLine(["the treasury's address typed in the box above"])} />
          )}
          {phase === "looking" && <p role="status">Reading the chain...</p>}
          <StillWaiting
            active={phase === "looking"}
            what="the chain to read this creation"
            onRetry={() => void lookAt(lastLook.current)}
          />
          {look?.kind === "cannot" && (
            <p role="alert" data-testid="resume-cannot">
              {look.text}
            </p>
          )}
          {look?.kind === "finished" && (
            <p data-testid="resume-finished">
              This treasury is finished: no setup rule 0 is left and its rules are as planned.{" "}
              <Link href={`/treasury/${look.account}`}>Open the treasury</Link>
            </p>
          )}
          {unfinished && (
            <div data-testid="resume-plan" data-state={unfinished.state.holder}>
              <h2>
                {unfinished.account}:{" "}
                {unfinished.state.left.length === 0 && unfinished.state.holder === "creator"
                  ? "waiting for your governance signers"
                  : "not finished"}
              </h2>
              <ul data-testid="resume-lines">
                {keyed(unfinished.summary.lines).map(({ key, line }) => (
                  <li key={key}>{line}</li>
                ))}
              </ul>
              <Screen testid="resume-text" text={unfinished.text} />
              {unfinished.summary.blocked && (
                <p role="alert" data-testid="resume-blocked">
                  {unfinished.summary.blocked}
                </p>
              )}
              {mustRemove &&
                (proposerOf(unfinished.plan) ? (
                  <p>
                    <button
                      type="button"
                      data-testid="resume-remove-rule"
                      onClick={() => void postRemovalProposal(unfinished)}
                    >
                      Propose removing rule 0 as the passkey held here
                    </button>
                  </p>
                ) : (
                  <p data-testid="resume-no-proposer">
                    No signer's passkey is held in this browser, so this page cannot post the
                    proposal: a governance signer removes rule 0 from the browser that holds their
                    passkey.
                  </p>
                ))}
              {removal && (
                <div data-testid="resume-removal">
                  <Screen text={removal.text} />
                  {removal.id && (
                    <p>
                      Posted.{" "}
                      <Link href={`/proposal/${removal.id}`} data-testid="resume-removal-link">
                        Signers approve it on its page
                      </Link>
                    </p>
                  )}
                </div>
              )}
              {!mustRemove && unfinished.summary.blocked === undefined && (
                <>
                  <p>
                    <label>
                      Type the code, {unfinished.token}, to finish it{" "}
                      <input
                        name="typed-code"
                        data-testid="resume-typed"
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        value={typed}
                        onChange={(e) => setTyped(e.target.value)}
                      />
                    </label>
                  </p>
                  <p>
                    <label>
                      <input
                        name="yes"
                        data-testid="resume-yes"
                        type="checkbox"
                        checked={yes}
                        onChange={(e) => setYes(e.target.checked)}
                      />{" "}
                      I have read what is done and what is left, and finish the treasury
                    </label>
                  </p>
                  <p>
                    <button
                      type="button"
                      data-testid="resume-go"
                      disabled={!canGo}
                      onClick={() => void finish(unfinished)}
                    >
                      Finish the treasury
                    </button>
                  </p>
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
            </div>
          )}
          {phase === "working" && (
            <p data-testid="resume-prompt-line" role="status">
              {promptText === "" ? "Working: no passkey prompt is open." : promptText}
            </p>
          )}
          {steps.length > 0 && (
            <div data-testid="resume-steps">
              <h2>Steps</h2>
              <ol>
                {steps.map((s, n) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a log that only grows at its end
                  <li key={`${n}:${s.step}`} data-testid="resume-step">
                    {s.step}
                    {s.txHash && (
                      <>
                        {" "}
                        <a href={explorer(s.txHash)} target="_blank" rel="noreferrer noopener">
                          {s.txHash.slice(0, 12)}
                        </a>
                      </>
                    )}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {phase === "stopped" && stopped && <Screen testid="resume-stopped" text={stopped} />}
          {outcome && result && unfinished && (
            <div
              data-testid="resume-result"
              data-state={result.bootstrapRemoved ? "finished" : "not-finished"}
            >
              <h2>
                {result.bootstrapRemoved ? "Treasury finished" : "Treasury NOT FINISHED"}:{" "}
                <span data-testid="resume-account">{result.account}</span>
              </h2>
              <Screen
                testid="resume-rules"
                text={ruleSummary(result.rules, unfinished.plan, result.account).join("\n")}
              />
              <Screen
                testid="resume-linter"
                text={
                  uniqueFindings(result).length === 0
                    ? "Linter: no findings."
                    : uniqueFindings(result)
                        .map((f) => `${f.severity.toUpperCase()} ${f.message}`)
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
              <p>
                <Link href={`/treasury/${result.account}`} data-testid="resume-treasury-link">
                  Open the treasury
                </Link>
              </p>
            </div>
          )}
          <pre data-testid="resume-message" role={message ? "alert" : undefined}>
            {message}
          </pre>
        </section>
      )}
    </main>
  );
}
