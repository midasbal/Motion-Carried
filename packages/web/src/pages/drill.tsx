import { useRef, useState } from "react";
import { neededLine } from "../data/approve.js";
import { withDeadline } from "../data/deadline.js";
import { type DrillAnswer, loadDrillChoices, runDrill, runDrillEach } from "../data/drill.js";
import type { AppEnv } from "../data/env.js";
import { failureText } from "../data/text.js";
import type { TreasuryReads } from "../data/treasury-read.js";
import { Asks, Placeholder } from "../design/kit/index.js";
import { Screen, StillNeeded } from "./parts.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

/**
 * If keys were lost: the same read-only dry run as `carried drill`. It signs nothing, sends nothing and
 * posts nothing, so it asks for no key. The person marks the keys and reads what remains, what is gone,
 * whether the rest could still change the signers and rules, and the command that would carry out the
 * recovery.
 */
export function DrillSection({
  app,
  address,
  reads,
}: {
  app: AppEnv;
  address: string;
  reads: TreasuryReads;
}) {
  const choices = useAsync(`drill:${address}`, () => loadDrillChoices(app, reads), "the chain");
  const [lost, setLost] = useState<readonly string[]>([]);
  const [allowLowering, setAllowLowering] = useState(false);
  const [replace, setReplace] = useState("");
  const [phase, setPhase] = useState<"idle" | "working" | "done" | "error">("idle");
  const [answer, setAnswer] = useState<DrillAnswer | undefined>();
  const [message, setMessage] = useState("");
  const lastRun = useRef<() => void>(() => undefined);
  const call = useRef(0);

  async function go(work: () => Promise<DrillAnswer>): Promise<void> {
    const mine = ++call.current;
    lastRun.current = () => void go(work);
    setPhase("working");
    setMessage("");
    setAnswer(undefined);
    try {
      const made = await withDeadline("the chain", work);
      if (mine !== call.current) return;
      setAnswer(made);
      setPhase("done");
    } catch (e) {
      if (mine !== call.current) return;
      setMessage(failureText(e));
      setPhase("error");
    }
  }

  // An answer belongs to the inputs it was made from: changing one removes it, with its recovery
  // commands, and a run still in flight is dropped when it ends.
  const inputsChanged = (): void => {
    call.current += 1;
    setAnswer(undefined);
    setMessage("");
    setPhase("idle");
  };
  const toggle = (id: string): void => {
    inputsChanged();
    setLost((rows) => (rows.includes(id) ? rows.filter((r) => r !== id) : [...rows, id]));
  };

  return (
    <section
      className="pg-sec"
      data-testid="drill"
      data-state={choices.phase === "ready" ? phase : choices.phase}
    >
      <div className="pg-sec-head">
        <h2 className="pg-sec-title">If keys were lost</h2>
        <p className="pg-sec-lead">
          A dry run: it signs nothing, sends nothing and posts nothing, and needs no key. Mark the
          keys that would be lost to see which capabilities remain, which are gone and why, and
          whether the rest could still change the signers and rules.
        </p>
      </div>
      <Asks asks={["read"]} />
      {choices.phase === "loading" && (
        <Placeholder label="Reading the treasury's signers from Stellar" />
      )}
      {choices.phase === "loading" && (
        <StillWaiting active what="the treasury's signers from the chain" onRetry={choices.retry} />
      )}
      {choices.phase === "error" && (
        <>
          <p role="alert">{choices.error}</p>
          <p>
            <Retry onRetry={choices.retry} />
          </p>
        </>
      )}
      {choices.phase === "ready" && (
        <>
          <fieldset>
            <legend>Keys that would be lost</legend>
            {choices.value.signers.map((s) => (
              <p key={s.id}>
                <label>
                  <input
                    type="checkbox"
                    name="lost"
                    data-testid="drill-lost"
                    data-id={s.id}
                    data-label={s.label}
                    checked={lost.includes(s.id)}
                    onChange={() => toggle(s.id)}
                  />{" "}
                  {s.label}
                </label>
              </p>
            ))}
          </fieldset>
          <p>
            <label>
              <input
                type="checkbox"
                name="allow-lowering"
                checked={allowLowering}
                onChange={(e) => {
                  inputsChanged();
                  setAllowLowering(e.currentTarget.checked);
                }}
              />{" "}
              Let the draft lower a threshold the remaining signers could never meet (a security
              decision: read what the draft says it lowers before carrying it out)
            </label>
          </p>
          {choices.value.classic && (
            <p>
              <label>
                Replacement signers, one per line as G address and :WEIGHT (weight 1 when left out){" "}
                <textarea
                  name="replace"
                  rows={2}
                  value={replace}
                  onChange={(e) => {
                    inputsChanged();
                    setReplace(e.currentTarget.value);
                  }}
                />
              </label>
            </p>
          )}
          <p>
            <button
              type="button"
              data-testid="drill-run"
              disabled={phase === "working" || lost.length === 0}
              onClick={() =>
                void go(() => runDrill(app, address, lost, reads, { allowLowering, replace }))
              }
            >
              Drill the loss of the marked keys
            </button>{" "}
            <button
              type="button"
              data-testid="drill-each"
              disabled={phase === "working"}
              onClick={() => void go(() => runDrillEach(app, address, reads))}
            >
              Drill every key in turn
            </button>
          </p>
          {phase !== "working" && (
            <StillNeeded
              text={neededLine(lost.length === 0 ? ["at least one key marked as lost above"] : [])}
            />
          )}
          <StillWaiting
            active={phase === "working"}
            what="the chain to work out what would remain (nothing is sent)"
            onRetry={() => lastRun.current()}
          />
          {phase === "error" && (
            <>
              <p role="alert" data-testid="drill-error">
                {message}
              </p>
              <p>
                <Retry onRetry={() => lastRun.current()} />
              </p>
            </>
          )}
          {answer && (
            <div
              data-testid="drill-answer"
              data-recovery={
                answer.possible === undefined ? "each" : answer.possible ? "possible" : "impossible"
              }
            >
              <Screen testid="drill-result" text={answer.text} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
