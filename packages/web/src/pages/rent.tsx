import { DEFAULT_HORIZON_DAYS } from "@motion-carried/core";
import { useRef, useState } from "react";
import { neededLine } from "../data/approve.js";
import { withDeadline } from "../data/deadline.js";
import {
  loadRent,
  planRentExtend,
  planRentRestore,
  type RentDone,
  type RentPlan,
  rentConfirmation,
  rentSubject,
  sendRent,
} from "../data/rent.js";
import { failureText } from "../data/text.js";
import { Link, useLeaveGuard } from "../router.js";
import { Screen, StillNeeded } from "./parts.js";
import type { PageProps } from "./props.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

type Phase = "idle" | "planning" | "planned" | "sending" | "done" | "error";

export function RentPage({ app, params }: PageProps) {
  const subject = rentSubject(params.address ?? "");
  if ("problem" in subject) {
    return (
      <main data-state="error">
        <h1>Rent</h1>
        <p role="alert">{subject.problem}</p>
      </main>
    );
  }
  return <Rent app={app} address={subject.address} />;
}

function Rent({ app, address }: { app: PageProps["app"]; address: string }) {
  const load = useAsync(`rent:${address}`, () => loadRent(app, address), "the Soroban RPC");
  const [days, setDays] = useState(String(DEFAULT_HORIZON_DAYS));
  const [phase, setPhase] = useState<Phase>("idle");
  useLeaveGuard(
    phase === "planning" || phase === "sending",
    "A rent extension or a restore is running from this page. If you leave now, the transaction may still reach the network with nothing on screen to show whether it did; read the treasury's rent page again afterwards.",
  );
  const [plan, setPlan] = useState<RentPlan | undefined>();
  const [typed, setTyped] = useState("");
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState<string[]>([]);
  const [done, setDone] = useState<RentDone | undefined>();
  /** The plan is being read: only reads and a simulation, so it may be asked again at once. */
  const [reading, setReading] = useState(false);
  const lastAsk = useRef<"extend" | "restore">("extend");
  const call = useRef(0);

  async function ask(kind: "extend" | "restore"): Promise<void> {
    const mine = ++call.current;
    lastAsk.current = kind;
    setPhase("planning");
    setReading(true);
    setMessage("");
    setPlan(undefined);
    setTyped("");
    setDone(undefined);
    setProgress([]);
    try {
      const made = await withDeadline("the Soroban RPC", () =>
        kind === "extend"
          ? planRentExtend(app, address, Number(days))
          : planRentRestore(app, address),
      );
      if (mine !== call.current) return;
      setPlan(made);
      setPhase(made.nothing ? "idle" : "planned");
      if (made.nothing) setMessage(made.nothing);
    } catch (e) {
      if (mine !== call.current) return;
      setMessage(failureText(e));
      setPhase("error");
    } finally {
      if (mine === call.current) setReading(false);
    }
  }

  async function send(p: RentPlan): Promise<void> {
    call.current++;
    setReading(false);
    setPhase("sending");
    setMessage("");
    setProgress([]);
    try {
      const result = await sendRent(app, p, typed, (line) =>
        setProgress((rows) => [...rows, line]),
      );
      setDone(result);
      setPlan(undefined);
      setPhase("done");
      load.reload();
    } catch (e) {
      // Whatever stopped it, the plan is gone: pressing the same button again would send the same
      // priced transactions again, those that landed included. Only a fresh plan is offered.
      setPlan(undefined);
      setTyped("");
      setMessage(failureText(e));
      setPhase("error");
    }
  }

  const state =
    load.phase !== "ready"
      ? load.phase
      : phase === "planning" || phase === "sending"
        ? "working"
        : "ready";
  return (
    <main data-state={state} data-phase={phase} data-testid="rent">
      <h1>Rent of {address}</h1>
      <p>
        An entry of a contract keeps working while its rent is paid; when the rent runs out the
        entry is archived and nothing that needs it works until someone restores it. Anyone can
        extend or restore an entry: the treasury's owners do not have to approve, and the one who
        pays only pays the rent.
      </p>
      <p>
        <Link href={`/treasury/${address}`}>Open the treasury page</Link>
      </p>
      {load.phase === "loading" && <p>Loading...</p>}
      {load.phase === "loading" && (
        <StillWaiting
          active
          what="the contract's entries from the Soroban RPC"
          onRetry={load.retry}
        />
      )}
      {load.phase === "error" && (
        <>
          <p role="alert">{load.error}</p>
          <p>
            <Retry onRetry={load.retry} />
          </p>
        </>
      )}
      {load.phase === "ready" && (
        <>
          <Screen testid="rent-health" text={load.value.health} />
          {load.value.readOnly !== undefined ? (
            <p data-testid="rent-readonly">{load.value.readOnly}</p>
          ) : (
            <>
              <h2>Extend</h2>
              <p>
                <label>
                  Keep every entry for at least this many days{" "}
                  <input
                    name="days"
                    data-testid="rent-days"
                    type="number"
                    min="1"
                    value={days}
                    onChange={(e) => setDays(e.currentTarget.value)}
                  />
                </label>{" "}
                <button
                  type="button"
                  data-testid="rent-plan-extend"
                  disabled={phase === "planning" || phase === "sending"}
                  onClick={() => void ask("extend")}
                >
                  Show the extend plan and its price
                </button>
              </p>
              <h2>Restore</h2>
              <p>
                {load.value.archived > 0
                  ? `${load.value.archived} ${load.value.archived === 1 ? "entry is" : "entries are"} archived.`
                  : "No entry is archived."}{" "}
                <button
                  type="button"
                  data-testid="rent-plan-restore"
                  disabled={phase === "planning" || phase === "sending"}
                  onClick={() => void ask("restore")}
                >
                  Show the restore plan and its price
                </button>
              </p>
              <StillWaiting
                active={phase === "planning"}
                what="the Soroban RPC to price the plan (nothing is sent while it is priced)"
                {...(reading ? { onRetry: () => void ask(lastAsk.current) } : {})}
              />
              {message !== "" && (
                <p role={phase === "error" ? "alert" : "status"} data-testid="rent-message">
                  {message}
                </p>
              )}
              {phase === "error" && !done && (
                <p>
                  <Retry onRetry={() => void ask(lastAsk.current)} label="Ask for the plan again" />
                </p>
              )}
              {plan && !plan.nothing && (
                <div data-testid="rent-plan" data-state={plan.kind}>
                  <Screen testid="rent-plan-text" text={plan.text} />
                  <p data-testid="rent-confirm-sentence">
                    You are confirming: {rentConfirmation(plan)}. Type the plan code {plan.code} to
                    confirm; only then is a key made in this page and funded from the faucet to pay
                    for it. That key pays only: it is never a signer and is never saved.
                  </p>
                  <p>
                    <label>
                      Plan code{" "}
                      <input
                        name="code"
                        data-testid="rent-code"
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        value={typed}
                        onChange={(e) => setTyped(e.currentTarget.value.trim())}
                      />
                    </label>{" "}
                    <button
                      type="button"
                      data-testid="rent-send"
                      disabled={typed !== plan.code || phase === "sending"}
                      onClick={() => void send(plan)}
                    >
                      {plan.kind === "extend"
                        ? "Extend with a key made in this page"
                        : "Restore with a key made in this page"}
                    </button>
                  </p>
                  {phase !== "sending" && (
                    <StillNeeded
                      text={neededLine(
                        typed === plan.code ? [] : [`the plan code ${plan.code} typed in the box`],
                      )}
                    />
                  )}
                </div>
              )}
              <StillWaiting
                active={phase === "sending"}
                what="the network to take the transactions"
                sends
              />
              {progress.length > 0 && <Screen testid="rent-progress" text={progress.join("\n")} />}
              {done && (
                <div data-testid="rent-done" data-state="done">
                  <Screen testid="rent-done-text" text={done.lines.join("\n")} />
                  {done.moreArchived > 0 && (
                    <p>
                      <button
                        type="button"
                        data-testid="rent-plan-restore-again"
                        onClick={() => void ask("restore")}
                      >
                        Show the restore plan for the rest
                      </button>
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </main>
  );
}
