import { useEffect, useState } from "react";
import {
  type ApproveView,
  approvalResultNow,
  approveRearms,
  approveWithPasskey,
  approveWithPaste,
  approveWithWallet,
  confirmed,
  loadApprove,
  type PostedApprovals,
  postApprovals,
  signingExport,
  stillNeeded,
  type Taken,
  type Typed,
} from "../data/approve.js";
import type { AppEnv } from "../data/env.js";
import { goOnWithout } from "../data/independent.js";
import { exampleReasonFor } from "../data/reference.js";
import { failureText } from "../data/text.js";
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
  onChanged,
  example = false,
  exampleTreasury,
  everyChunkRun = false,
}: {
  app: AppEnv;
  id: string;
  /** The example treasury's address, so its reason says "keys" or "passkeys" as its signers were. */
  exampleTreasury?: string;
  /** Names the proposal as it stands, so the section reads it again when it changes. */
  revision: string;
  onChanged: () => void;
  /** The reference treasury: what is signed is shown, and no way to approve is on. */
  example?: boolean;
  /** Every chunk of the proposal has run: what the box said about the next chunk is no longer true. */
  everyChunkRun?: boolean;
}) {
  const load = useAsync(`approve:${id}:${revision}`, () => loadApprove(app, id));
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
    load.phase === "loading"
      ? "working"
      : load.phase === "error"
        ? "error"
        : load.value.kind === "unavailable"
          ? "unavailable"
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
      setPosted(await postApprovals(app, view, await make()));
      setPostedAt(revision);
      setPhase("done");
      onChanged();
    } catch (e) {
      setProblem(failureText(e));
      setPhase("error");
    }
  }

  return (
    <section data-testid="approve" data-state={state}>
      <h3>Approve</h3>
      {load.phase === "loading" && <p>Loading...</p>}
      {load.phase === "loading" && (
        <StillWaiting active what="the proposal from the pool" onRetry={load.retry} />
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
        <ApproveBody
          example={example}
          exampleTreasury={exampleTreasury}
          view={load.value.view}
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
      <p data-testid="approve-result">
        {posted ? approvalResultNow(posted, everyChunkRun) : problem}
      </p>
    </section>
  );
}

function ApproveBody(props: {
  example: boolean;
  exampleTreasury: string | undefined;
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
    !props.example && confirmed(view.plan, typed) && phase !== "working" && blocked === undefined;
  const smart = view.proposal.kind === "smart";
  return (
    <div>
      <p>What you are about to approve, every chunk of it:</p>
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
      <Confirmation plan={view.plan} typed={typed} setTyped={props.setTyped} verb="approve" />
      {props.example && (
        <p data-testid="approve-example">{exampleReasonFor(props.exampleTreasury)}</p>
      )}
      {!props.example && phase !== "working" && (
        <StillNeeded text={stillNeeded(view.plan, typed, blocked)} />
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
      <p>
        {view.passkeys.length > 0 && (
          <button
            type="button"
            data-testid="approve-passkey"
            disabled={!ok}
            onClick={() => props.onPasskey(view)}
          >
            Approve with a passkey
          </button>
        )}{" "}
        <button
          type="button"
          data-testid="approve-wallet"
          disabled={!ok}
          onClick={() => props.onWallet(view)}
        >
          Approve with a wallet
        </button>{" "}
        <button type="button" data-testid="approve-paste" disabled={!ok} onClick={props.onPaste}>
          Approve with a signed result pasted back
        </button>
      </p>
      <p>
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
    </div>
  );
}
