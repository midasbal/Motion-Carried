import { useState } from "react";
import { confirmed, type Typed } from "../data/approve.js";
import type { AppEnv } from "../data/env.js";
import {
  type Actor,
  CANCEL_SENTENCE,
  defaultActor,
  type LifecycleKind,
  type LifecycleView,
  loadLifecycle,
  NO_SIGNER_HERE,
  offersFor,
  type PreparedAction,
  type Proving,
  prepareAction,
  proveAction,
  sendAction,
  WITHDRAW_SENTENCE,
} from "../data/lifecycle.js";
import { failureText } from "../data/text.js";
import { ExampleOff, keyed, WalletCaveat } from "./parts.js";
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
  onChanged,
  example = false,
  exampleTreasury,
}: {
  app: AppEnv;
  id: string;
  /** The example treasury's address, so its reason says "keys" or "passkeys" as its signers were. */
  exampleTreasury?: string;
  revision: string;
  onChanged: () => void;
  /** The reference treasury: no signer can act, so both actions are shown off with the reason. */
  example?: boolean;
}) {
  const load = useAsync(`lifecycle:${id}:${revision}`, () => loadLifecycle(app, id));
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
    load.phase === "loading"
      ? "working"
      : load.phase === "error"
        ? "error"
        : load.value.kind === "unavailable"
          ? "unavailable"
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
  return (
    <section data-testid="lifecycle" data-state={state}>
      <h3>Cancel the proposal or withdraw an approval</h3>
      {load.phase === "loading" && <p>Loading...</p>}
      {load.phase === "loading" && (
        <StillWaiting active what="the proposal and the treasury's signers" onRetry={load.retry} />
      )}
      {load.phase === "error" && (
        <>
          <p role="alert">{load.error}</p>
          <p>
            <Retry onRetry={load.retry} />
          </p>
        </>
      )}
      {load.phase === "ready" && load.value.kind === "unavailable" && <p>{load.value.why}</p>}
      {load.phase === "ready" && load.value.kind === "ready" && (
        <Body
          view={load.value.view}
          who={whoOf(load.value.view)}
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
      <p data-testid="lifecycle-result" role={phase === "error" ? "alert" : undefined}>
        {result}
      </p>
    </section>
  );
}

function Body(props: {
  view: LifecycleView;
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
  const ready = actor !== undefined && confirmedNow && phase !== "working";
  const canWithdraw = ready && actor.approval !== undefined;
  const pick = (kind: LifecycleKind, ok: boolean) => (
    <p>
      {offers === undefined || (!offers.passkey && !offers.elsewhere) ? null : offers.passkey ? (
        <button
          type="button"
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
        </button>
      ) : (
        <>
          <button
            type="button"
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
          </button>{" "}
          <button
            type="button"
            data-testid={`lifecycle-${kind}-paste`}
            disabled={!ok}
            onClick={() => props.startPaste(view, kind)}
          >
            Sign elsewhere and paste the signature
          </button>
        </>
      )}
      {offers?.elsewhere && !offers.passkey && <WalletCaveat />}
    </p>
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
            Type {view.plan.token} to cancel or withdraw{" "}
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
      <h4>Cancel the proposal</h4>
      {pick("cancel", ready)}
      <h4>Withdraw this signer's approval</h4>
      <p>{WITHDRAW_SENTENCE}</p>
      {actor?.approval === undefined && (
        <p data-testid="lifecycle-no-approval">
          {actor === undefined
            ? "Choose a signer first."
            : "This signer has no approval on the proposal, so there is nothing to withdraw."}
        </p>
      )}
      {actor?.approval !== undefined && pick("withdraw", canWithdraw)}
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
