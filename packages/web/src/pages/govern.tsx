import { recognise } from "@motion-carried/core";
import { useState } from "react";
import type { GovernChange } from "../data/govern.js";
import { governRows } from "../data/govern-rules.js";
import { loadPropose } from "../data/propose.js";
import { Link } from "../router.js";
import { GovernPanel } from "./govern-panel.js";
import type { PageProps } from "./props.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

export function GovernPage({ app, params }: PageProps) {
  const named = recognise(params.address ?? "");
  if (named.kind !== "treasury") {
    return (
      <main data-state="error">
        <h1>Change a treasury</h1>
        <p role="alert">That is not a treasury address (a G or a C address).</p>
      </main>
    );
  }
  if (named.classic) {
    return (
      <main data-state="unavailable">
        <h1>Change {named.address}</h1>
        <p>
          This is a classic treasury: its signers and thresholds are changed with the command line (
          <code>carried govern classic {named.address}</code>).
        </p>
        <p>
          <Link href={`/treasury/${named.address}`}>Back to the treasury</Link>
        </p>
      </main>
    );
  }
  return <Govern app={app} address={named.address} />;
}

function Govern({ app, address }: { app: PageProps["app"]; address: string }) {
  const rules = useAsync(`govern-target:${address}`, () => loadPropose(app, address));
  const [rule, setRule] = useState("");
  const [to, setTo] = useState("");
  const loaded = rules.phase === "ready" ? rules.value : undefined;
  const rows = loaded?.kind === "ready" ? governRows(loaded.target.state) : [];
  const chosen = rule !== "" ? rule : String(rows[0]?.id ?? "");
  const approvals = Number(to);
  const complete =
    chosen !== "" && to.trim() !== "" && Number.isInteger(approvals) && approvals > 0;
  const change: GovernChange | undefined = complete
    ? { kind: "threshold", rule: Number(chosen), to: approvals }
    : undefined;
  const problem =
    to.trim() !== "" && !complete
      ? "Write the number of approvals as a whole number above zero."
      : undefined;
  return (
    <main data-state={rules.phase === "loading" ? "loading" : rules.phase}>
      <h1>Change the treasury {address}</h1>
      <p>
        A change is drafted here by the same code the command line uses, checked against the chain
        and the pool, and posted as a proposal. Nothing changes until the signers approve it on its
        page and it is executed. Other changes (signers, limits, rule ends) are made with the
        command line for now (<code>carried govern --help</code>).
      </p>
      <p>
        <Link href={`/treasury/${address}`}>Back to the treasury</Link>
      </p>
      {rules.phase === "loading" && <p>Loading...</p>}
      {rules.phase === "loading" && (
        <StillWaiting active what="the treasury's rules from the chain and the pool" />
      )}
      {rules.phase === "error" && (
        <>
          <p role="alert">{rules.error}</p>
          <p>
            <Retry onRetry={rules.retry} />
          </p>
        </>
      )}
      {loaded?.kind === "unavailable" && <p data-testid="govern-unavailable">{loaded.why}</p>}
      {loaded?.kind === "ready" && (
        <section data-testid="govern-threshold">
          <h2>Change how many approvals a rule needs</h2>
          {rows.length === 0 ? (
            <p>This treasury has no rule whose approvals can be changed here.</p>
          ) : (
            <>
              <p>
                <label>
                  Rule{" "}
                  <select name="rule" value={chosen} onChange={(e) => setRule(e.target.value)}>
                    {rows.map((r) => (
                      <option key={r.id} value={String(r.id)}>
                        {r.text}
                      </option>
                    ))}
                  </select>
                </label>
              </p>
              <p>
                <label>
                  Approvals the rule needs after the change{" "}
                  <input
                    name="threshold"
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={to}
                    onChange={(e) => setTo(e.target.value)}
                  />
                </label>
              </p>
              <GovernPanel
                app={app}
                address={address}
                change={change}
                problem={problem}
                loaded={loaded}
              />
            </>
          )}
        </section>
      )}
    </main>
  );
}
