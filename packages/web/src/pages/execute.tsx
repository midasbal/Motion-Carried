import { checkTypedId } from "@motion-carried/core";
import { useMemo, useRef, useState } from "react";
import { neededLine } from "../data/approve.js";
import { withDeadline } from "../data/deadline.js";
import type { AppEnv } from "../data/env.js";
import {
  type ExecuteOutcome,
  type ExecutePaste,
  executeFrom,
  executeWithPageKey,
  executeWithWallet,
  finishExecutorPaste,
  PAGE_KEY_SENTENCE,
  pageKeyRefusal,
  prepareExecutorPaste,
} from "../data/execute.js";
import type { SharedRead } from "../data/proposal.js";
import { walletTxSigner } from "../data/signers.js";
import { failureText } from "../data/text.js";
import { Button, ConfirmStep, Notice } from "../design/kit/index.js";
import { useLeaveGuard } from "../router.js";
import { StillNeeded } from "./parts.js";
import { PasteArea } from "./paste.js";
import { StillWaiting } from "./waiting.js";

type Phase = "idle" | "working" | "done" | "error";

const TYPE_THE_ID = "Type the id shown above to continue.";

/** True when the only thing missing is the typed id: that is what the line under a disabled button says. */
const idReason = (phase: Phase, plan: Parameters<typeof checkTypedId>[0], typed: string): boolean =>
  phase !== "working" && !checkTypedId(plan, typed);

function Outcome({ outcome }: { outcome: ExecuteOutcome }) {
  return (
    <>
      <Notice
        tone={outcome.stopped ? "warning" : "success"}
        title={outcome.summary}
        testId="execute-result"
      >
        <p>
          {outcome.chunks.map((c) => (
            <span key={c.number}>
              {" "}
              Step {c.number}: {c.state}
              {c.txHash && c.explorer && (
                <>
                  , transaction{" "}
                  <a href={c.explorer} rel="noreferrer noopener" target="_blank">
                    {c.txHash}
                  </a>
                  {c.ledger !== undefined ? ` (ledger ${c.ledger})` : ""}
                </>
              )}
              .
            </span>
          ))}
        </p>
      </Notice>
      {outcome.notes.length > 0 && (
        <pre data-testid="execute-notes">{outcome.notes.join("\n\n")}</pre>
      )}
    </>
  );
}

/** The execute part of the proposal page: the account that pays the fees signs, with a wallet or in any tool, and the chunk is sent. */
export function ExecuteSection({
  app,
  id,
  shared,
  onChanged,
  quiet = false,
  noun = "payout",
}: {
  /** The proposal has ended: nothing is said here unless something was sent from this section. */
  quiet?: boolean;
  /** "payout" or "change", for the words of the action. */
  noun?: string;
  app: AppEnv;
  id: string;
  /** What the page read of the proposal: this section shows from it and reads nothing more. */
  shared: SharedRead;
  onChanged: () => void;
}) {
  // Everything this section shows is in what the page already read: nothing is read to show it.
  const load = useMemo(() => executeFrom(app, shared), [app, shared]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [executor, setExecutor] = useState("");
  const [typed, setTyped] = useState("");
  const [paste, setPaste] = useState<ExecutePaste | undefined>();
  const [signed, setSigned] = useState("");
  const [outcome, setOutcome] = useState<ExecuteOutcome | undefined>();
  const [problem, setProblem] = useState("");
  const [progress, setProgress] = useState("");
  /** The transaction to sign elsewhere is being prepared: only reads and a simulation, so it may be asked again at once. */
  const [preparing, setPreparing] = useState(false);
  const call = useRef(0);
  /** A send (or a prepare-and-send) is running in this section: nothing else is started until it ends. */
  const sending = useRef(false);

  useLeaveGuard(
    phase === "working",
    "A transaction is being prepared or sent from this page. If you leave now, it may still reach the network with nothing on screen to show whether it did; check the proposal's page afterwards.",
  );
  const keyRefusal = pageKeyRefusal(app);
  // After a send the proposal reads as run and the section is "unavailable" for more: what the send did stays shown, and the state stays the send's.
  const state = load.kind === "unavailable" && outcome === undefined ? "unavailable" : phase;

  async function attempt(work: () => Promise<ExecuteOutcome | undefined>): Promise<void> {
    // A second press while a send is under way (a double click lands before the page redraws) is
    // not a second send: the button is only disabled after the redraw, this is the first line of defence.
    if (sending.current) return;
    sending.current = true;
    call.current++;
    setPreparing(false);
    setPhase("working");
    setProblem("");
    setProgress("");
    setOutcome(undefined);
    try {
      const done = await work();
      if (done) {
        setOutcome(done);
        setPaste(undefined);
        setSigned("");
      }
      setPhase(done?.stopped ? "error" : "done");
      onChanged();
    } catch (e) {
      setProblem(failureText(e));
      setPhase("error");
    } finally {
      sending.current = false;
    }
  }

  const wallet = (): Promise<void> =>
    attempt(async () => {
      const kit = (await import("../signers/kits.js")).varialKit(app.network);
      const address = await kit.connect();
      setExecutor(address);
      return executeWithWallet(app, id, walletTxSigner(kit, address), typed);
    });

  const pageKey = (): Promise<void> =>
    attempt(() => executeWithPageKey(app, id, typed, setProgress));

  async function prepare(): Promise<void> {
    const mine = ++call.current;
    setPhase("working");
    setPreparing(true);
    setProblem("");
    setProgress("");
    setOutcome(undefined);
    try {
      const made = await withDeadline("the chain", () =>
        prepareExecutorPaste(app, id, executor, typed),
      );
      if (mine !== call.current) return;
      setPaste(made);
      setPhase("done");
      onChanged();
    } catch (e) {
      if (mine !== call.current) return;
      setProblem(failureText(e));
      setPhase("error");
    } finally {
      if (mine === call.current) setPreparing(false);
    }
  }

  const send = (pasted: ExecutePaste): Promise<void> =>
    attempt(() => finishExecutorPaste(app, id, pasted.prepared, signed));

  // Once the proposal has ended and nothing was sent from here, there is nothing to carry out.
  if (quiet && load.kind === "unavailable" && outcome === undefined && problem === "") return null;
  return (
    <section data-testid="execute" data-state={state} className="pp-act">
      {load.kind === "unavailable" && (
        <Notice tone="info" title="Nothing to carry out here">
          {load.why}
        </Notice>
      )}
      {load.kind === "ready" && (
        <ConfirmStep
          testId="execute-step"
          title={`Carry out this ${noun}`}
          asks={keyRefusal === undefined ? ["chain", "faucet"] : ["chain"]}
          undo={`Sends the approved ${noun} to Stellar. It runs once and cannot be undone. Anyone may do this: the approvals authorize it and the account that signs only pays the fees (a classic treasury's transactions are sent inside a fee-bump of that account).`}
          action={
            <div className="pp-row">
              <Button
                data-testid="execute-wallet"
                disabled={phase === "working" || !checkTypedId(load.plan, typed)}
                {...(idReason(phase, load.plan, typed) ? { reason: TYPE_THE_ID } : {})}
                onClick={() => void wallet()}
              >
                Connect a wallet and send
              </Button>
              <Button
                press="line"
                data-testid="execute-paste"
                disabled={phase === "working" || !checkTypedId(load.plan, typed)}
                {...(idReason(phase, load.plan, typed) ? { reason: TYPE_THE_ID } : {})}
                onClick={() => void prepare()}
              >
                Prepare the transaction to sign in any wallet
              </Button>
              {keyRefusal === undefined && (
                <Button
                  press="line"
                  data-testid="execute-page-key"
                  disabled={phase === "working" || !checkTypedId(load.plan, typed)}
                  {...(idReason(phase, load.plan, typed) ? { reason: TYPE_THE_ID } : {})}
                  onClick={() => void pageKey()}
                >
                  Pay the fees with a key made in this page (1 faucet request)
                </Button>
              )}
            </div>
          }
        >
          <p>
            <label>
              Account that pays the fees (G address){" "}
              <input
                name="executor"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={executor}
                onChange={(e) => setExecutor(e.target.value)}
              />
            </label>
          </p>
          <p>
            <label>
              Type the proposal's short id {load.plan.token}, the start of the fingerprint on this
              page, to execute{" "}
              <input
                name="confirm-id"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            </label>{" "}
            ({load.plan.reasons.join("; ")})
          </p>
          {phase !== "working" && (
            <StillNeeded
              text={neededLine(
                checkTypedId(load.plan, typed)
                  ? []
                  : [`the proposal's short id ${load.plan.token} typed in the box`],
              )}
            />
          )}
          <p data-testid="execute-wallet-note">
            <small>
              The wallet button uses the Varial extension and has not been tried with a real one:
              tests sign with a local key standing in for the wallet.
            </small>
          </p>
          {keyRefusal === undefined && (
            <p data-testid="execute-page-key-note">{PAGE_KEY_SENTENCE}</p>
          )}
          {phase === "working" && (
            <Notice
              tone="info"
              busy
              title={preparing ? "Preparing the transaction" : "Sending to Stellar"}
              testId="execute-working"
            >
              {progress !== "" ? (
                <p data-testid="execute-progress">{progress}</p>
              ) : (
                <p>
                  {preparing
                    ? "Reading Stellar to build the transaction you will sign."
                    : "Waiting for Stellar's record. Keep this tab open."}
                </p>
              )}
            </Notice>
          )}
          <StillWaiting
            active={phase === "working" && !outcome?.done}
            what={
              preparing
                ? "the chain to prepare the transaction"
                : "the network, the pool or the faucet"
            }
            sends={!preparing}
            {...(preparing ? { onRetry: () => void prepare() } : {})}
          />
          {paste && (
            <div>
              {paste.notes.length > 0 && (
                <pre data-testid="execute-facts">{paste.notes.join("\n\n")}</pre>
              )}
              <p>Network passphrase: {paste.passphrase}</p>
              <PasteArea
                exportLabel="Sign this transaction exactly as it is"
                exportText={paste.export}
                signedLabel="The signed transaction (base64 XDR)"
                signed={signed}
                setSigned={setSigned}
                submitLabel="Check and send"
                disabled={phase === "working"}
                onSubmit={() => void send(paste)}
              />
            </div>
          )}
        </ConfirmStep>
      )}
      {problem && <Notice tone="error" title={problem} testId="execute-result" />}
      {outcome && <Outcome outcome={outcome} />}
    </section>
  );
}
