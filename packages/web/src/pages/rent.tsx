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
import {
  Asks,
  BackLink,
  Disclosure,
  Notice,
  Page,
  PageHead,
  PageSection,
  Placeholder,
  Confirmation as Result,
  ShortId,
  useToast,
} from "../design/kit/index.js";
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
      <Page
        state="error"
        head={
          <PageHead
            label="Rent"
            title="Rent"
            lead="How long each part of a contract lives on Stellar, and paying to keep it."
          />
        }
      >
        <Notice tone="error" title="There is no rent to show here">
          {subject.problem}
        </Notice>
        <p>
          <Link href="/inspect">Look up a real account</Link> or{" "}
          <Link href="/">go back to the first page</Link>.
        </p>
      </Page>
    );
  }
  return <Rent app={app} address={subject.address} />;
}

function Rent({ app, address }: { app: PageProps["app"]; address: string }) {
  const load = useAsync(`rent:${address}`, () => loadRent(app, address), "the Soroban RPC");
  const toast = useToast();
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
      toast({
        tone: "success",
        title: "Rent paid",
        text: "The transactions landed. The parts above show their new time left.",
      });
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
  const archived = load.phase === "ready" ? load.value.archived : 0;
  const busy = phase === "planning" || phase === "sending";
  return (
    <Page
      state={state}
      testId="rent"
      head={
        <PageHead
          back={<BackLink address={address} />}
          label="Rent"
          title="Rent"
          lead={
            <>
              Stellar keeps each part of contract{" "}
              <ShortId value={address} label="contract address" copy={false} /> while its rent is
              paid. Anyone can pay it.
            </>
          }
          status={
            load.phase !== "ready"
              ? "Reading the rent"
              : archived > 0
                ? `${archived} ${archived === 1 ? "part is" : "parts are"} archived`
                : "Nothing is archived"
          }
          tone={load.phase === "ready" && archived > 0 ? "warning" : "neutral"}
        />
      }
    >
      <p>
        When the rent of a part runs out it is archived, and nothing that needs it works until
        someone restores it. The treasury's owners do not have to approve: whoever pays only pays
        the rent.
      </p>
      {load.phase === "loading" && (
        <Placeholder label="Reading the contract's parts from Stellar" />
      )}
      {load.phase === "loading" && (
        <StillWaiting
          active
          what="the contract's entries from the Soroban RPC"
          onRetry={load.retry}
        />
      )}
      {load.phase === "error" && (
        <Notice
          tone="error"
          title="The rent could not be read"
          action={<Retry onRetry={load.retry} />}
        >
          {load.error.replace(/ Try again\.$/, "")}
        </Notice>
      )}
      {load.phase === "ready" && (
        <>
          <PageSection title="How long each part lives" id="rent-parts">
            <p data-testid="rent-verdict">{load.value.health.split("\n")[0]}</p>
            <Disclosure summary="Every part, one by one and what each would cost">
              <Screen testid="rent-health" text={load.value.health} />
            </Disclosure>
          </PageSection>
          {load.value.readOnly !== undefined ? (
            <Notice tone="info" title="Read only here" testId="rent-readonly">
              {load.value.readOnly}
            </Notice>
          ) : (
            <>
              <PageSection title="Extend" id="rent-extend">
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
                    disabled={busy}
                    onClick={() => void ask("extend")}
                  >
                    Show the extend plan and its price
                  </button>
                </p>
                <Asks asks={["read"]} />
                <p>Prices the extension on Stellar. Nothing is sent.</p>
              </PageSection>
              <PageSection title="Restore" id="rent-restore">
                <p>
                  {archived > 0
                    ? `${archived} ${archived === 1 ? "entry is" : "entries are"} archived.`
                    : "No entry is archived."}{" "}
                  <button
                    type="button"
                    data-testid="rent-plan-restore"
                    disabled={busy || archived === 0}
                    onClick={() => void ask("restore")}
                  >
                    Show the restore plan and its price
                  </button>
                </p>
                {archived === 0 ? (
                  <p data-testid="rent-restore-reason">
                    Nothing is archived, so there is nothing to restore.
                  </p>
                ) : (
                  <>
                    <Asks asks={["read"]} />
                    <p>Prices the restore on Stellar. Nothing is sent.</p>
                  </>
                )}
              </PageSection>
              {phase === "planning" && (
                <Notice tone="info" busy title="Pricing on Stellar..." testId="rent-doing" />
              )}
              {phase === "sending" && (
                <Notice tone="info" busy title="Sending to Stellar..." testId="rent-doing">
                  Each transaction is sent and waited for in turn. Keep this page open.
                </Notice>
              )}
              <StillWaiting
                active={phase === "planning"}
                what="the price from the Soroban RPC"
                {...(reading ? { onRetry: () => void ask(lastAsk.current) } : {})}
              />
              {message !== "" && (
                <Notice
                  tone={phase === "error" ? "error" : "info"}
                  title={phase === "error" ? "That did not finish" : "Nothing to do"}
                  testId="rent-message"
                >
                  {message}
                </Notice>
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
                  <Asks asks={["faucet", "chain"]} />
                  <p data-testid="rent-send-before">
                    Asks the faucet for free test coins for a key made for this page, then sends the
                    transactions to Stellar. It cannot be undone: rent paid is spent.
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
                what="the transactions from the network"
                sends
              />
              {progress.length > 0 && <Screen testid="rent-progress" text={progress.join("\n")} />}
              {done && (
                <div data-testid="rent-done" data-state="done">
                  <Result
                    tone="success"
                    title="Done"
                    next="the parts above show their new time left."
                  >
                    What was sent, and where to see it on Stellar's record, is below.
                  </Result>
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
    </Page>
  );
}
