import { recognise } from "@motion-carried/core";
import { useState } from "react";
import { loadPropose } from "../data/propose.js";
import { isReferenceTreasury } from "../data/reference.js";
import { Link } from "../router.js";
import {
  AddSignerForm,
  ExpiryForm,
  GOVERN_KINDS,
  type GovernKind,
  LimitForm,
  RemoveRuleForm,
  RemoveSignerForm,
  ThresholdForm,
} from "./govern-forms.js";
import { ExampleBanner } from "./parts.js";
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
  const [kind, setKind] = useState<GovernKind>("threshold");
  const loaded = rules.phase === "ready" ? rules.value : undefined;
  return (
    <main data-state={rules.phase === "loading" ? "loading" : rules.phase}>
      <h1>Change the treasury {address}</h1>
      {isReferenceTreasury(address) && <ExampleBanner />}
      <p>
        A change is drafted here by the same code the command line uses, checked against the chain
        and the pool, and posted as a proposal. Nothing changes until the signers approve it on its
        page and it is executed. The weights of a weighted rule, and adding or removing a policy,
        are not changed by this product.
      </p>
      <p>
        <Link href={`/treasury/${address}`}>Back to the treasury</Link>
      </p>
      {rules.phase === "loading" && <p>Loading...</p>}
      {rules.phase === "loading" && (
        <StillWaiting
          active
          what="the treasury's rules from the chain and the pool"
          onRetry={rules.retry}
        />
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
        <>
          <p>
            <label>
              What to change{" "}
              <select
                name="govern-kind"
                value={kind}
                onChange={(e) => setKind(e.target.value as GovernKind)}
              >
                {GOVERN_KINDS.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.text}
                  </option>
                ))}
              </select>
            </label>
          </p>
          {kind === "threshold" && <ThresholdForm app={app} address={address} loaded={loaded} />}
          {kind === "signers-add" && <AddSignerForm app={app} address={address} loaded={loaded} />}
          {kind === "signers-remove" && (
            <RemoveSignerForm app={app} address={address} loaded={loaded} />
          )}
          {kind === "limit" && <LimitForm app={app} address={address} loaded={loaded} />}
          {kind === "expiry" && <ExpiryForm app={app} address={address} loaded={loaded} />}
          {kind === "rule-remove" && <RemoveRuleForm app={app} address={address} loaded={loaded} />}
        </>
      )}
    </main>
  );
}
