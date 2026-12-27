import { useState } from "react";
import {
  type ApproveView,
  approvalResultNow,
  approveWithPasskey,
  approveWithPaste,
  approveWithWallet,
  confirmed,
  loadApprove,
  type PostedApprovals,
  postApprovals,
  signingExport,
  type Taken,
  type Typed,
} from "../data/approve.js";
import type { AppEnv } from "../data/env.js";
import { goOnWithout } from "../data/independent.js";
import { EXAMPLE_REASON } from "../data/reference.js";
import { failureText } from "../data/text.js";
import { Confirmation, keyed, SecondCheckGate } from "./parts.js";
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
  everyChunkRun = false,
}: {
  app: AppEnv;
  id: string;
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
  const [problem, setProblem] = useState("");
  const [typed, setTyped] = useState<Typed>({ id: "", tails: [], yes: false });
  const [pasting, setPasting] = useState(false);
  const [address, setAddress] = useState("");
  const [signed, setSigned] = useState("");

  const state =
    load.phase === "loading"
      ? "working"
      : load.phase === "error"
        ? "error"
        : load.value.kind === "unavailable"
          ? "unavailable"
          : phase;

  async function run(view: ApproveView, make: () => Promise<Taken>): Promise<void> {
    setPhase("working");
    setPosted(undefined);
    setProblem("");
    try {
      setPosted(await postApprovals(app, view, await make()));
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
          view={load.value.view}
          typed={typed}
          setTyped={setTyped}
          phase={phase}
          pasting={pasting}
          address={address}
          setAddress={setAddress}
          signed={signed}
          setSigned={setSigned}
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
                sessions: [await approveWithPasskey(app, view, passkeyKit(app.network))],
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
  view: ApproveView;
  typed: Typed;
  setTyped: (t: Typed) => void;
  phase: Phase;
  pasting: boolean;
  address: string;
  setAddress: (a: string) => void;
  signed: string;
  setSigned: (s: string) => void;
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
      {props.example && <p data-testid="approve-example">{EXAMPLE_REASON}</p>}
      {view.passkeyNote !== "" && <p data-testid="approve-passkeys">{view.passkeyNote}</p>}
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
