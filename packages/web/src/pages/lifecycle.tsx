import { useMemo, useState } from "react";
import { confirmed, lifecycleStillNeeded, type Typed } from "../data/approve.js";
import type { AppEnv } from "../data/env.js";
import {
  type Actor,
  CANCEL_SENTENCE,
  defaultActor,
  type LifecycleKind,
  type LifecycleLoad,
  type LifecycleView,
  lifecycleFrom,
  lifecycleVerdict,
  NO_SIGNER_HERE,
  offersFor,
  type PreparedAction,
  type Proving,
  prepareAction,
  proveAction,
  readSignersState,
  sendAction,
  WITHDRAW_SENTENCE,
} from "../data/lifecycle.js";
import type { SharedRead } from "../data/proposal.js";
import { ProposalMovedOn } from "../data/signing.js";
import { failureText } from "../data/text.js";
import { Button, ConfirmStep, Notice, Placeholder } from "../design/kit/index.js";
import { ExampleOff, keyed, StillNeeded, WalletCaveat } from "./parts.js";
import { PasteArea } from "./paste.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

type Phase = "idle" | "working" | "done" | "error";

/**
 * Cancel the proposal in the pool, or withdraw one signer's approval from it: the same two actions
 * as `carried cancel` and `carried withdraw`, signed by a signer's passkey or G key and sent through
 * the same pool routes. The confirmation says what the action does and, as at the command line, the
 * proposal's short id is typed when its decode carries a warning.
 */
export function LifecycleSection({
  app,
  id,
  revision,
  shared,
  onChanged,
  example = false,
  exampleTreasury,
  quiet = false,
  noun = "payout",
}: {
  /** The proposal has ended: nothing is said here when there is nothing to cancel or withdraw. */
  quiet?: boolean;
  /** "payout" or "change", for the words of the actions. */
  noun?: string;
  app: AppEnv;
  id: string;
  /** The example treasury's address, so its reason says "keys" or "passkeys" as its signers were. */
  exampleTreasury?: string;
  /** Names the proposal as it stands, so the reads that follow it are asked again when it changes. */
  revision: string;
  /** What the page read of the proposal: the section shows from it and reads only what the page does not hold. */
  shared: SharedRead;
  onChanged: () => void;
  /** The reference treasury: no signer can act, so both actions are shown off with the reason. */
  example?: boolean;
}) {
  // The reason nothing can be done, from the proposal the page holds: no read.
  const verdict = lifecycleVerdict(app, shared.proposal);
  const open = verdict === undefined && !example;
  const known = shared.screen.state;
  // What truly needs a read: the payee guard (one read for the whole page, already under way) and, only when the page could not read the treasury, its signers.
  const payees = useAsync(
    `lifecycle-payees:${id}:${revision}`,
    () => (open ? shared.payees() : Promise.resolve(undefined)),
    "the chain and the pool",
  );
  const signers = useAsync(
    `lifecycle-signers:${id}:${revision}`,
    () =>
      open && known === undefined
        ? readSignersState(app, shared.proposal)
        : Promise.resolve(undefined),
    "the chain",
  );
  const signersState = known ?? (signers.phase === "ready" ? signers.value : undefined);
  const payeeCheck = payees.phase === "ready" ? payees.value : undefined;
  const load = useMemo<LifecycleLoad | undefined>(
    () =>
      verdict !== undefined
        ? { kind: "unavailable", why: verdict }
        : signersState === undefined
          ? undefined
          : lifecycleFrom(app, shared, signersState, payeeCheck),
    [app, shared, verdict, signersState, payeeCheck],
  );
  /** The payee guard has not answered: the plan may still change, so nothing is offered yet. */
  const checking = open && payees.phase === "loading";
  const [phase, setPhase] = useState<Phase>("idle");
  // "" until the person chooses: then the first signer this browser holds, and none when it holds none.
  const [chosen, setChosen] = useState("");
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState<Typed>({ id: "", tails: [], yes: false });
  const [pasting, setPasting] = useState<LifecycleKind | undefined>();
  const [signed, setSigned] = useState("");
  const [held, setHeld] = useState<PreparedAction | undefined>();
  const [result, setResult] = useState("");

  const state =
    load?.kind === "unavailable"
      ? "unavailable"
      : payees.phase === "error" || signers.phase === "error"
        ? "error"
        : checking || (open && signersState === undefined)
          ? "working"
          : phase;

  const whoOf = (view: LifecycleView): number =>
    chosen === "" ? defaultActor(view.actors) : Number(chosen);

  async function act(view: LifecycleView, kind: LifecycleKind, how: Proving): Promise<void> {
    const actor = view.actors[whoOf(view)];
    if (!actor) return;
    setPhase("working");
    setResult("");
    try {
      // A signature made elsewhere is for the message that was shown, with its time: that one is kept.
      const action =
        how.kind === "paste" && held ? held : prepareAction(app, view, kind, actor, reason);
      const proof = await proveAction(app, action, how);
      const done = await sendAction(app, action, proof);
      setResult(done.text);
      setPasting(undefined);
      setHeld(undefined);
      setSigned("");
      setPhase("done");
      onChanged();
    } catch (e) {
      setResult(failureText(e));
      setPhase("error");
      // The proposal moved on elsewhere: read it again, so the status line says what it is now.
      if (e instanceof ProposalMovedOn) onChanged();
    }
  }

  function startPaste(view: LifecycleView, kind: LifecycleKind): void {
    const actor = view.actors[whoOf(view)];
    if (!actor) return;
    try {
      setHeld(prepareAction(app, view, kind, actor, reason));
      setPasting(kind);
      setResult("");
    } catch (e) {
      setResult(failureText(e));
      setPhase("error");
    }
  }

  if (example) {
    return (
      <section data-testid="lifecycle" data-state="unavailable">
        <h3>Cancel the proposal or withdraw an approval</h3>
        <p>
          <ExampleOff
            testid="lifecycle-cancel"
            label="Cancel the proposal"
            address={exampleTreasury}
          />
        </p>
        <p>
          <ExampleOff
            testid="lifecycle-withdraw"
            label="Withdraw an approval"
            address={exampleTreasury}
          />
        </p>
      </section>
    );
  }
  // Once the proposal has ended there is nothing to cancel or withdraw: the page says so once.
  if (quiet && verdict !== undefined && result === "") return null;
  return (
    <section data-testid="lifecycle" data-state={state} className="pp-act">
      <h3 className="pp-sub">Change your mind</h3>
      {open && signers.phase === "loading" && (
        <>
          <Placeholder label="Reading the treasury's signers from the chain" lines={2} />
          <p data-testid="lifecycle-reading">
            Reading the treasury's signers from the chain, to list who can act.
          </p>
          <StillWaiting active what="the chain" onRetry={signers.retry} />
        </>
      )}
      {signers.phase === "error" && (
        <>
          <p role="alert">{signers.error.replace(/ Try again\.$/, "")}</p>
          <p>
            <Retry onRetry={signers.retry} />
          </p>
        </>
      )}
      {/* The payee check is one read for the whole page: the Approve section says what it is waiting
          for, with its "still waiting" line and its retry, once. This section only says that its
          buttons wait for the same check. */}
      {checking && (
        <p data-testid="lifecycle-reading">
          The buttons below wait for the same payee check as the Approve section.
        </p>
      )}
      {payees.phase === "error" && (
        <p data-testid="lifecycle-reading">
          The payee check did not answer, so the buttons below stay off.
        </p>
      )}
      {load?.kind === "unavailable" && (
        <Notice tone="info" title="Nothing to change here">
          {load.why}
        </Notice>
      )}
      {load?.kind === "ready" && (
        <Body
          noun={noun}
          view={load.view}
          who={whoOf(load.view)}
          checking={checking || payees.phase === "error"}
          setWho={(v) => {
            setChosen(String(v));
            setPasting(undefined);
            setHeld(undefined);
          }}
          reason={reason}
          setReason={setReason}
          typed={typed}
          setTyped={setTyped}
          phase={phase}
          pasting={pasting}
          signed={signed}
          setSigned={setSigned}
          exported={held?.message ?? ""}
          app={app}
          act={act}
          startPaste={startPaste}
        />
      )}
      {result === "" ? (
        <p data-testid="lifecycle-result" hidden />
      ) : (
        <Notice
          tone={phase === "error" ? "error" : "success"}
          title={result}
          testId="lifecycle-result"
        />
      )}
    </section>
  );
}

function Body(props: {
  noun: string;
  view: LifecycleView;
  /** The payee guard has not answered (or failed): the plan may change, so the buttons stay off. */
  checking: boolean;
  who: number;
  setWho: (v: number) => void;
  reason: string;
  setReason: (v: string) => void;
  typed: Typed;
  setTyped: (t: Typed) => void;
  phase: Phase;
  pasting: LifecycleKind | undefined;
  signed: string;
  setSigned: (v: string) => void;
  exported: string;
  app: AppEnv;
  act: (view: LifecycleView, kind: LifecycleKind, how: Proving) => Promise<void>;
  startPaste: (view: LifecycleView, kind: LifecycleKind) => void;
}) {
  const { view, typed, setTyped, phase } = props;
  const actor: Actor | undefined = view.actors[props.who];
  const offers = actor === undefined ? undefined : offersFor(actor);
  if (view.actors.length === 0) {
    return (
      <p>
        No current signer of this treasury can sign a message for the pool from here (a signer that
        is a contract account cannot), so a proposal is cancelled or an approval withdrawn with the
        command line (<code>carried cancel</code>, <code>carried withdraw</code>).
      </p>
    );
  }
  const typedId = view.plan.kind === "type-id";
  const confirmedNow = typedId ? confirmed(view.plan, { ...typed, tails: [] }) : typed.yes;
  const ready = actor !== undefined && confirmedNow && phase !== "working" && !props.checking;
  const canWithdraw = ready && actor.approval !== undefined;
  const pick = (kind: LifecycleKind, ok: boolean) => (
    <div className="pp-row">
      {offers === undefined || (!offers.passkey && !offers.elsewhere) ? null : offers.passkey ? (
        <Button
          press="line"
          data-testid={`lifecycle-${kind}-passkey`}
          disabled={!ok}
          onClick={() =>
            void (async () => {
              const { passkeyKit } = await import("../signers/kits.js");
              await props.act(view, kind, { kind: "passkey", kit: passkeyKit(props.app.network) });
            })()
          }
        >
          {kind === "cancel" ? "Cancel it with the passkey" : "Withdraw with the passkey"}
        </Button>
      ) : (
        <>
          <Button
            press="line"
            data-testid={`lifecycle-${kind}-wallet`}
            disabled={!ok}
            onClick={() =>
              void (async () => {
                const { varialKit } = await import("../signers/kits.js");
                await props.act(view, kind, { kind: "wallet", kit: varialKit(props.app.network) });
              })()
            }
          >
            {kind === "cancel" ? "Cancel it with a wallet" : "Withdraw with a wallet"}
          </Button>
          <Button
            press="line"
            data-testid={`lifecycle-${kind}-paste`}
            disabled={!ok}
            onClick={() => props.startPaste(view, kind)}
          >
            Sign elsewhere and paste the signature
          </Button>
        </>
      )}
      {offers?.elsewhere && !offers.passkey && <WalletCaveat />}
    </div>
  );
  return (
    <div>
      <ul data-testid="lifecycle-facts">
        {keyed(view.facts).map(({ key, line }) => (
          <li key={key}>{line}</li>
        ))}
      </ul>
      <p>
        <label>
          Act as{" "}
          <select
            name="lifecycle-signer"
            value={props.who < 0 ? "" : String(props.who)}
            onChange={(e) => props.setWho(Number(e.target.value))}
          >
            {props.who < 0 && (
              <option value="" disabled>
                Choose a signer
              </option>
            )}
            {view.actors.map((a, i) => (
              <option key={a.label} value={String(i)}>
                {a.label}
                {a.heldHere ? " (held in this browser)" : ""}
                {a.approval ? " (has approved)" : ""}
              </option>
            ))}
          </select>
        </label>
      </p>
      {!view.actors.some((a) => a.heldHere) && (
        <p data-testid="lifecycle-none-here">{NO_SIGNER_HERE}</p>
      )}
      {offers && offers.why !== "" && <p data-testid="lifecycle-actor-note">{offers.why}</p>}
      <p>{CANCEL_SENTENCE}</p>
      <p>
        <label>
          Why, shown to the other signers (optional){" "}
          <input
            name="lifecycle-reason"
            type="text"
            maxLength={200}
            autoComplete="off"
            value={props.reason}
            onChange={(e) => props.setReason(e.target.value)}
          />
        </label>
      </p>
      {typedId && view.plan.reasons.length > 0 && (
        <p>The proposal's short id must be typed because: {view.plan.reasons.join("; ")}.</p>
      )}
      {typedId ? (
        <p>
          <label>
            Type the proposal's short id {view.plan.token}, the start of the fingerprint on this
            page, to cancel or withdraw{" "}
            <input
              name="lifecycle-id"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={typed.id}
              onChange={(e) => setTyped({ ...typed, id: e.target.value })}
            />
          </label>
        </p>
      ) : (
        <p>
          <label>
            <input
              name="lifecycle-yes"
              type="checkbox"
              checked={typed.yes}
              onChange={(e) => setTyped({ ...typed, yes: e.target.checked })}
            />{" "}
            I have read what cancelling or withdrawing does to this proposal in the pool
          </label>
        </p>
      )}
      {phase !== "working" && (
        <StillNeeded
          text={lifecycleStillNeeded({
            actorChosen: actor !== undefined,
            plan: view.plan,
            typed,
            checking: props.checking,
          })}
        />
      )}
      {phase === "working" && (
        <Notice tone="info" busy title="Waiting for your passkey" testId="lifecycle-working">
          Then your change is posted to the pool. Keep this tab open.
        </Notice>
      )}
      {actor?.approval !== undefined ? (
        <ConfirmStep
          title="Withdraw your approval"
          asks={["passkey"]}
          undo={`${WITHDRAW_SENTENCE} The ${props.noun} then needs one more approval again.`}
          action={pick("withdraw", canWithdraw)}
        />
      ) : (
        <p data-testid="lifecycle-no-approval">
          {actor === undefined
            ? "Choose a signer first."
            : "This signer has no approval on the proposal, so there is nothing to withdraw."}
        </p>
      )}
      <ConfirmStep
        title="Cancel the proposal"
        asks={["passkey"]}
        undo={`Stops this proposal for good; nothing is ${props.noun === "change" ? "changed" : "paid"}. It cannot be reopened: propose again if needed. ${CANCEL_SENTENCE}`}
        action={pick("cancel", ready)}
      />
      {props.pasting && (
        <PasteArea
          exportLabel={`Sign exactly this message as a SEP-53 message with ${actor?.label ?? "the signer's key"}`}
          exportText={props.exported}
          signedLabel="Signature (128 hexadecimal characters, or base64)"
          signed={props.signed}
          setSigned={props.setSigned}
          submitLabel="Check and send"
          onSubmit={() =>
            void props.act(view, props.pasting as LifecycleKind, {
              kind: "paste",
              signature: props.signed,
            })
          }
          disabled={!ready}
        />
      )}
    </div>
  );
}
