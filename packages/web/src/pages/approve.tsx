import { useState } from "react";
import {
  type ApproveView,
  approveWithPasskey,
  approveWithPaste,
  approveWithWallet,
  confirmed,
  loadApprove,
  postApprovals,
  signingExport,
  type Taken,
  type Typed,
} from "../data/approve.js";
import type { AppEnv } from "../data/env.js";
import { failureText } from "../data/text.js";
import { keyed } from "./parts.js";
import { PasteArea } from "./paste.js";
import { useAsync } from "./use-async.js";

type Phase = "idle" | "working" | "done" | "error";

/** The typed confirmation the plan asks for: the id, or a yes, and the end of each first-time payee's address. */
function Confirmation({
  view,
  typed,
  setTyped,
}: {
  view: ApproveView;
  typed: Typed;
  setTyped: (t: Typed) => void;
}) {
  const { plan } = view;
  return (
    <div>
      {plan.reasons.length > 0 && (
        <p>The proposal's id must be typed because: {plan.reasons.join("; ")}.</p>
      )}
      {plan.kind === "type-id" ? (
        <p>
          <label>
            Type {plan.token} to approve{" "}
            <input
              name="confirm-id"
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
              name="confirm-yes"
              type="checkbox"
              checked={typed.yes}
              onChange={(e) => setTyped({ ...typed, yes: e.target.checked })}
            />{" "}
            I have read what this proposal does and approve every chunk of it
          </label>
        </p>
      )}
      {plan.firstPayees.map((address, i) => (
        <p key={address}>
          <label>
            This treasury has never paid {address}. Type its last {plan.typedTail} characters to go
            on{" "}
            <input
              name={`confirm-tail-${i}`}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={typed.tails[i] ?? ""}
              onChange={(e) => {
                const tails = [...typed.tails];
                tails[i] = e.target.value;
                setTyped({ ...typed, tails });
              }}
            />
          </label>
        </p>
      ))}
    </div>
  );
}

/** The approve part of the proposal page: what is signed, the confirmation, and three ways to sign. */
export function ApproveSection({
  app,
  id,
  revision,
  onChanged,
}: {
  app: AppEnv;
  id: string;
  /** Names the proposal as it stands, so the section reads it again when it changes. */
  revision: string;
  onChanged: () => void;
}) {
  const load = useAsync(`approve:${id}:${revision}`, () => loadApprove(app, id));
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState("");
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
    setResult("");
    try {
      setResult(await postApprovals(app, view, await make()));
      setPhase("done");
      onChanged();
    } catch (e) {
      setResult(failureText(e));
      setPhase("error");
    }
  }

  return (
    <section data-testid="approve" data-state={state}>
      <h3>Approve</h3>
      {load.phase === "loading" && <p>Loading...</p>}
      {load.phase === "error" && <p role="alert">{load.error}</p>}
      {load.phase === "ready" && load.value.kind === "unavailable" && <p>{load.value.why}</p>}
      {load.phase === "ready" && load.value.kind === "ready" && (
        <ApproveBody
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
      <p data-testid="approve-result">{result}</p>
    </section>
  );
}

function ApproveBody(props: {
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
  const { view, typed, phase } = props;
  const blocked = view.independent.blocked;
  const ok = confirmed(view.plan, typed) && phase !== "working" && blocked === undefined;
  const smart = view.proposal.kind === "smart";
  return (
    <div>
      <p>What you are about to approve, every chunk of it:</p>
      <ul data-testid="confirm-facts">
        {keyed(view.facts).map((f) => (
          <li key={f.key}>{f.line}</li>
        ))}
      </ul>
      {blocked !== undefined && (
        <p role="alert" data-testid="independent-blocked">
          Approving is blocked here. {blocked}
        </p>
      )}
      <Confirmation view={view} typed={typed} setTyped={props.setTyped} />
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
        The wallet button talks to the Varial extension. Any other wallet or tool works through the
        pasted result: sign exactly what is shown and paste what it gives back.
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
