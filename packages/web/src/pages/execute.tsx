import { checkTypedId } from "@motion-carried/core";
import { useRef, useState } from "react";
import { withDeadline } from "../data/deadline.js";
import type { AppEnv } from "../data/env.js";
import {
  type ExecuteOutcome,
  type ExecutePaste,
  executeWithPageKey,
  executeWithWallet,
  finishExecutorPaste,
  loadExecute,
  PAGE_KEY_SENTENCE,
  pageKeyRefusal,
  prepareExecutorPaste,
} from "../data/execute.js";
import { walletTxSigner } from "../data/signers.js";
import { failureText } from "../data/text.js";
import { useLeaveGuard } from "../router.js";
import { PasteArea } from "./paste.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

type Phase = "idle" | "working" | "done" | "error";

function Outcome({ outcome }: { outcome: ExecuteOutcome }) {
  return (
    <>
      <p data-testid="execute-result">
        {outcome.summary}
        {outcome.chunks.map((c) => (
          <span key={c.number}>
            {" "}
            Chunk {c.number}: {c.state}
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
  revision,
  onChanged,
}: {
  app: AppEnv;
  id: string;
  revision: string;
  onChanged: () => void;
}) {
  const load = useAsync(`execute:${id}:${revision}`, () => loadExecute(app, id));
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

  useLeaveGuard(
    phase === "working",
    "A transaction is being prepared or sent from this page. If you leave now, it may still reach the network with nothing on screen to show whether it did; check the proposal's page afterwards.",
  );
  const keyRefusal = pageKeyRefusal(app);
  const state =
    load.phase === "loading"
      ? "working"
      : load.phase === "error"
        ? "error"
        : load.value.kind === "unavailable"
          ? "unavailable"
          : phase;

  async function attempt(work: () => Promise<ExecuteOutcome | undefined>): Promise<void> {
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

  return (
    <section data-testid="execute" data-state={state}>
      <h3>Execute</h3>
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
        <div>
          <p>
            Anyone may run a ready proposal: the approvals authorize it and the account that signs
            here only pays the fees (a classic treasury's transactions are sent inside a fee-bump of
            that account).
          </p>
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
              Type {load.value.plan.token} to execute{" "}
              <input
                name="confirm-id"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            </label>{" "}
            ({load.value.plan.reasons.join("; ")})
          </p>
          <p>
            <button
              type="button"
              data-testid="execute-wallet"
              disabled={phase === "working" || !checkTypedId(load.value.plan, typed)}
              onClick={() => void wallet()}
            >
              Connect a wallet and send
            </button>{" "}
            <button
              type="button"
              data-testid="execute-paste"
              disabled={phase === "working" || !checkTypedId(load.value.plan, typed)}
              onClick={() => void prepare()}
            >
              Prepare the transaction to sign in any wallet
            </button>
            {keyRefusal === undefined && (
              <>
                {" "}
                <button
                  type="button"
                  data-testid="execute-page-key"
                  disabled={phase === "working" || !checkTypedId(load.value.plan, typed)}
                  onClick={() => void pageKey()}
                >
                  Pay the fees with a key made in this page (1 faucet request)
                </button>
              </>
            )}
          </p>
          <p data-testid="execute-wallet-note">
            <small>
              The wallet button uses the Varial extension and has not been tried with a real one:
              tests sign with a local key standing in for the wallet.
            </small>
          </p>
          {keyRefusal === undefined && (
            <p data-testid="execute-page-key-note">{PAGE_KEY_SENTENCE}</p>
          )}
          {phase === "working" && progress !== "" && (
            <p data-testid="execute-progress">{progress}</p>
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
        </div>
      )}
      {problem && (
        <p role="alert" data-testid="execute-result">
          {problem}
        </p>
      )}
      {outcome && <Outcome outcome={outcome} />}
    </section>
  );
}
