import { useEffect, useMemo, useState } from "react";
import {
  type ApproveView,
  approvalResultNow,
  approveFrom,
  approveRearms,
  approveWithPasskey,
  approveWithPaste,
  approveWithWallet,
  confirmed,
  type PostedApprovals,
  postApprovals,
  signingExport,
  stillNeeded,
  type Taken,
  type Typed,
} from "../data/approve.js";
import type { AppEnv } from "../data/env.js";
import { goOnWithout } from "../data/independent.js";
import type { SharedRead } from "../data/proposal.js";
import { exampleReasonFor } from "../data/reference.js";
import { ProposalMovedOn } from "../data/signing.js";
import { failureText } from "../data/text.js";
import { Button, ConfirmStep, Notice, Placeholder } from "../design/kit/index.js";
import { Confirmation, keyed, SecondCheckGate, StillNeeded } from "./parts.js";
import { PasteArea } from "./paste.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

type Phase = "idle" | "working" | "done" | "error";

/** The approve part of the proposal page: what is signed, the confirmation, and three ways to sign. */
export function ApproveSection({
  app,
  id,
  revision,
  shared,
  onChanged,
  example = false,
  exampleTreasury,
  everyChunkRun = false,
  quiet = false,
  noun = "payout",
}: {
  /** The proposal has ended: nothing is said here when there is nothing to approve. */
  quiet?: boolean;
  /** "payout" or "change", for the words of the action. */
  noun?: string;
  app: AppEnv;
  id: string;
  /** The example treasury's address, so its reason says "keys" or "passkeys" as its signers were. */
  exampleTreasury?: string;
  /** Names the proposal as it stands, so what follows it is read again when it changes. */
  revision: string;
  /** What the page read of the proposal: this section shows from it and reads only the payee guard. */
  shared: SharedRead;
  /** Asks the page to read the proposal again; the status the pool answered, when there is one, is shown at once. */
  onChanged: (status?: string) => void;
  /** The reference treasury: what is signed is shown, and no way to approve is on. */
  example?: boolean;
  /** Every chunk of the proposal has run: what the box said about the next chunk is no longer true. */
  everyChunkRun?: boolean;
}) {
  // What is shown comes from what the page read. The one thing it did not hold is the payee guard's
  // answer (which payees are new to this treasury): it is read once for the page and was started with
  // it. Until it answers, the facts show and the buttons wait, and the section says why.
  const first = useMemo(() => approveFrom(app, shared), [app, shared]);
  const asking = first.kind === "ready" && !example;
  const payees = useAsync(
    `approve-payees:${id}:${revision}`,
    () => (asking ? shared.payees() : Promise.resolve(undefined)),
    "the chain and the pool",
  );
  const payeeCheck = payees.phase === "ready" ? payees.value : undefined;
  const load = useMemo(
    () => (payeeCheck === undefined ? first : approveFrom(app, shared, payeeCheck)),
    [app, shared, first, payeeCheck],
  );
  const checking = asking && payees.phase !== "ready";
  const [phase, setPhase] = useState<Phase>("idle");
  const [posted, setPosted] = useState<PostedApprovals | undefined>();
  /** The proposal's revision when the last approval was posted: a different one means it has been read again since. */
  const [postedAt, setPostedAt] = useState<string | undefined>();
  const [problem, setProblem] = useState("");
  const [typed, setTyped] = useState<Typed>({ id: "", tails: [], yes: false });
  const [pasting, setPasting] = useState(false);
  const [address, setAddress] = useState("");
  const [signed, setSigned] = useState("");
  /** The key data of the held passkey the person chose to approve as; empty until one is chosen (the first is asked for). */
  const [chosen, setChosen] = useState("");

  const state =
    load.kind === "unavailable" && posted === undefined
      ? "unavailable"
      : payees.phase === "error"
        ? "error"
        : checking
          ? "working"
          : phase;

  // The section is armed again once the proposal has been read after an approval (its approvals
  // changed): the result line stays, the typed confirmation is cleared, and the signers that have
  // not yet approved are offered, so a second signer on this device can approve without a reload.
  useEffect(() => {
    if (approveRearms(phase, postedAt, revision)) {
      setPhase("idle");
      setTyped({ id: "", tails: [], yes: false });
    }
  }, [phase, postedAt, revision]);

  async function run(view: ApproveView, make: () => Promise<Taken>): Promise<void> {
    setPhase("working");
    setPosted(undefined);
    setProblem("");
    try {
      const result = await postApprovals(app, view, await make());
      setPosted(result);
      setPostedAt(revision);
      setPhase("done");
      // The pool's answer is the newest read of the proposal: the page's status line takes it now.
      onChanged(result.status);
    } catch (e) {
      setProblem(failureText(e));
      setPhase("error");
      // The proposal moved on elsewhere: read it again, so the status line says what it is now.
      if (e instanceof ProposalMovedOn) onChanged();
    }
  }

  // Once the proposal has ended there is nothing to approve: the page says so once, not here.
  if (quiet && load.kind === "unavailable" && posted === undefined) return null;
  const result = posted ? approvalResultNow(posted, everyChunkRun) : problem;
  return (
    <section data-testid="approve" data-state={state} className="pp-act">
      {load.kind === "unavailable" && (
        <Notice tone="info" title="Nothing to approve here">
          {load.why}
        </Notice>
      )}
      {checking && payees.phase === "loading" && (
        <>
          <Placeholder label="Reading what this treasury has paid before" lines={2} />
          <p data-testid="approve-reading">
            Reading what this treasury has paid before, to tell which payees are new to it. The
            approve buttons wait for that; what you are approving is shown below.
          </p>
          <StillWaiting active what="the chain and the pool" onRetry={payees.retry} />
        </>
      )}
      {payees.phase === "error" && (
        <>
          <p role="alert">{payees.error.replace(/ Try again\.$/, "")}</p>
          <p>
            <Retry onRetry={payees.retry} />
          </p>
        </>
      )}
      {load.kind === "ready" && (
        <ApproveBody
          noun={noun}
          example={example}
          exampleTreasury={exampleTreasury}
          checking={checking}
          view={load.view}
          typed={typed}
          setTyped={setTyped}
          phase={phase}
          pasting={pasting}
          address={address}
          setAddress={setAddress}
          signed={signed}
          setSigned={setSigned}
          chosen={chosen}
          setChosen={setChosen}
          exportText={(view) => {
            try {
              return signingExport(
                app,
                view,
                address.trim() === "" ? undefined : address.trim(),
              ).join("\n");
            } catch (e) {
              return failureText(e);
            }
          }}
          onPasskey={(view) =>
            void run(view, async () => {
              const { passkeyKit } = await import("../signers/kits.js");
              return {
                sessions: [
                  await approveWithPasskey(
                    app,
                    view,
                    passkeyKit(app.network),
                    chosen === "" ? undefined : chosen,
                  ),
                ],
                notes: [],
              };
            })
          }
          onWallet={(view) =>
            void run(view, async () => {
              const wallet = (await import("../signers/kits.js")).varialKit(app.network);
              return approveWithWallet(app, view, wallet, await wallet.connect());
            })
          }
          onPaste={() => setPasting(true)}
          onSubmit={(view) =>
            void run(view, () =>
              approveWithPaste(
                app,
                view,
                signed,
                address.trim() === "" ? undefined : address.trim(),
              ),
            )
          }
        />
      )}
      {result === "" ? (
        <p data-testid="approve-result" hidden />
      ) : (
        <>
          <Notice tone={posted ? "success" : "error"} title={result} testId="approve-result" />
          {posted && (
            <p className="pp-note">
              Next:{" "}
              {posted.status === "ready"
                ? "it has every approval it needs, so anyone may carry it out."
                : "the other signers approve it; you can withdraw yours until it is carried out."}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function ApproveBody(props: {
  noun: string;
  example: boolean;
  exampleTreasury: string | undefined;
  /** The payee guard has not answered (or failed): the plan may still change, so no way of approving is on. */
  checking: boolean;
  view: ApproveView;
  typed: Typed;
  setTyped: (t: Typed) => void;
  phase: Phase;
  pasting: boolean;
  address: string;
  setAddress: (a: string) => void;
  signed: string;
  setSigned: (s: string) => void;
  chosen: string;
  setChosen: (key: string) => void;
  exportText: (view: ApproveView) => string;
  onPasskey: (view: ApproveView) => void;
  onWallet: (view: ApproveView) => void;
  onPaste: () => void;
  onSubmit: (view: ApproveView) => void;
}) {
  const { typed, phase } = props;
  const [skip, setSkip] = useState(false);
  const view = skip
    ? { ...props.view, independent: goOnWithout(props.view.independent) }
    : props.view;
  const blocked = view.independent.blocked;
  const ok =
    !props.example &&
    !props.checking &&
    confirmed(view.plan, typed) &&
    phase !== "working" &&
    blocked === undefined;
  const smart = view.proposal.kind === "smart";
  // Why the buttons are off, in one line under each (nothing while a send is under way).
  const reason =
    ok || phase === "working"
      ? undefined
      : props.example
        ? "This is an example: nothing can be approved here."
        : props.checking
          ? "Waiting for the payee check to finish."
          : blocked !== undefined
            ? "The second check stopped this payout."
            : "Type the fingerprint shown above to continue.";
  return (
    <ConfirmStep
      testId="approve-step"
      title={`Approve this ${props.noun}`}
      asks={["passkey"]}
      undo={`Asks your passkey to approve this exact ${props.noun}. Your device has rebuilt it from its raw bytes and the fingerprint matches. You can withdraw your approval until it is carried out.`}
      action={
        <div className="pp-row">
          {view.passkeys.length > 0 && (
            <Button
              data-testid="approve-passkey"
              disabled={!ok}
              {...(reason ? { reason } : {})}
              onClick={() => props.onPasskey(view)}
            >
              Approve with a passkey
            </Button>
          )}
          <Button
            press="line"
            data-testid="approve-wallet"
            disabled={!ok}
            {...(reason ? { reason } : {})}
            onClick={() => props.onWallet(view)}
          >
            Approve with a wallet
          </Button>
          <Button
            press="line"
            data-testid="approve-paste"
            disabled={!ok}
            {...(reason ? { reason } : {})}
            onClick={props.onPaste}
          >
            Approve with a signed result pasted back
          </Button>
        </div>
      }
    >
      <p>What you are about to approve, every step of it:</p>
      <ul data-testid="confirm-facts">
        {keyed(view.facts).map((f) => (
          <li key={f.key}>{f.line}</li>
        ))}
      </ul>
      <SecondCheckGate
        result={props.view.independent}
        skip={skip}
        setSkip={setSkip}
        verb="Approving"
      />
      <Confirmation
        plan={view.plan}
        typed={typed}
        setTyped={props.setTyped}
        verb="approve"
        code={{
          name: "proposal's short id",
          shownAt: "the start of the fingerprint on this page",
        }}
      />
      {props.example && (
        <p data-testid="approve-example">{exampleReasonFor(props.exampleTreasury)}</p>
      )}
      {!props.example && phase !== "working" && (
        <StillNeeded
          text={
            props.checking
              ? "Still needed: the read of what this treasury has paid before, to finish (see above)."
              : stillNeeded(view.plan, typed, blocked)
          }
        />
      )}
      {view.passkeyNote !== "" && <p data-testid="approve-passkeys">{view.passkeyNote}</p>}
      {view.choices.length > 1 && (
        <p>
          <label>
            Approve as{" "}
            <select
              data-testid="approve-as"
              value={view.choices.some((c) => c.key === props.chosen) ? props.chosen : ""}
              disabled={phase === "working"}
              onChange={(e) => props.setChosen(e.target.value)}
            >
              {view.choices[0]?.held !== true && (
                <option value="">Let the browser look for it (it may ask twice)</option>
              )}
              {view.choices.map((c, i) => (
                <option key={c.key} value={c.held && i === 0 ? "" : c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>{" "}
          <small>
            {view.choices[0]?.held === true
              ? `This browser holds ${view.choices.length} of the passkeys that can still approve.`
              : "None of the passkeys that can still approve was registered in this browser."}{" "}
            The browser is asked for one passkey at a time, so naming yours makes approving one
            prompt for each chunk.
          </small>
        </p>
      )}
      {phase === "working" && (
        <Notice tone="info" busy title="Waiting for your passkey" testId="approve-working">
          Then your approval is posted to the pool. Keep this tab open; nothing is paid by
          approving.
        </Notice>
      )}
      <p className="pp-note">
        The wallet button talks to the Varial extension through its published SDK. It has not been
        tried with a real extension: every test signs with a local key standing in for the wallet,
        through the same entry point, so a real wallet's own screen and behaviour are unverified.
        Any other wallet or tool works through the pasted result (tested the same way, with a local
        key): sign exactly what is shown and paste what it gives back.
        {smart &&
          " A wallet or a pasted result approves a smart treasury as a delegated G signer of its rules."}
      </p>
      {props.pasting && (
        <div>
          {smart && (
            <p>
              <label>
                G address of the delegated signer{" "}
                <input
                  name="signer-address"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={props.address}
                  onChange={(e) => props.setAddress(e.target.value)}
                />
              </label>
            </p>
          )}
          <PasteArea
            exportLabel={
              smart ? "Sign each line with signAuthEntry" : "Sign each transaction, unchanged"
            }
            exportText={props.exportText(view)}
            signed={props.signed}
            setSigned={props.setSigned}
            signedLabel={
              smart
                ? "Signatures (base64), one line per chunk"
                : "Signed transactions (base64 XDR), one line per chunk"
            }
            onSubmit={() => props.onSubmit(view)}
            disabled={!ok}
          />
        </div>
      )}
    </ConfirmStep>
  );
}
