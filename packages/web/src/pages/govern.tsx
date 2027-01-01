import { recognise } from "@motion-carried/core";
import { useState } from "react";
import { loadPropose } from "../data/propose.js";
import { isReferenceTreasury } from "../data/reference.js";
import {
  BackLink,
  Disclosure,
  Notice,
  Page,
  PageHead,
  Placeholder,
  ShortId,
} from "../design/kit/index.js";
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
      <Page
        state="error"
        head={
          <PageHead
            label="Change the rules"
            title="Change the rules"
            lead="Pick a treasury first: every change belongs to one."
          />
        }
      >
        <Notice tone="error" title="That is not a treasury address">
          A treasury address starts with C (a smart treasury) or G (a classic one) and is 56
          characters long. Open your treasury's page and choose the change from there.
        </Notice>
      </Page>
    );
  }
  if (named.classic) {
    return (
      <Page
        state="unavailable"
        head={
          <PageHead
            back={<BackLink address={named.address} />}
            label="Change the rules"
            title="Change the rules"
            lead="A classic treasury changes its signers and thresholds on the command line, not here."
            status="Command line only"
          />
        }
      >
        <Notice tone="info" title="This treasury is classic">
          Its signers and thresholds live in a Stellar account, so they are changed with a
          transaction the signers sign, not with a proposal on this page.
        </Notice>
        <Disclosure summary="Also on the command line">
          <pre>{`carried govern classic ${named.address}`}</pre>
          <p>
            <Link href="/docs/command-line">Every command line capability</Link>
          </p>
        </Disclosure>
        <p>
          <Link href={`/treasury/${named.address}`}>Back to the treasury</Link>
        </p>
      </Page>
    );
  }
  return <Govern app={app} address={named.address} />;
}

function Govern({ app, address }: { app: PageProps["app"]; address: string }) {
  const rules = useAsync(`govern-target:${address}`, () => loadPropose(app, address));
  const [kind, setKind] = useState<GovernKind>("threshold");
  const loaded = rules.phase === "ready" ? rules.value : undefined;
  return (
    <Page
      state={rules.phase === "loading" ? "loading" : rules.phase}
      head={
        <PageHead
          back={<BackLink address={address} />}
          label="Change the rules"
          title="Change the rules"
          lead={
            <>
              For treasury <ShortId value={address} label="treasury address" copy={false} />. Every
              change is a proposal: the governance signers approve it before it applies.
            </>
          }
          status={
            isReferenceTreasury(address) ? "Read only example" : "Nothing changes until approved"
          }
          tone={isReferenceTreasury(address) ? "info" : "neutral"}
        />
      }
    >
      {isReferenceTreasury(address) && <ExampleBanner />}
      <p>
        A change is drafted here, checked against Stellar and the pool, and posted as a proposal.
        Nothing changes until the signers approve it on its page and it is carried out. The weights
        of a weighted rule, and adding or removing a policy, are not changed by this product.
      </p>
      {rules.phase === "loading" && (
        <Placeholder label="Reading the treasury's rules from Stellar and the pool" />
      )}
      {rules.phase === "loading" && (
        <StillWaiting
          active
          what="the treasury's rules from the chain and the pool"
          onRetry={rules.retry}
        />
      )}
      {rules.phase === "error" && (
        <Notice
          tone="error"
          title="The treasury's rules could not be read"
          action={<Retry onRetry={rules.retry} />}
        >
          {rules.error.replace(/ Try again\.$/, "")}
        </Notice>
      )}
      {loaded?.kind === "unavailable" && (
        <Notice tone="warning" title="A change cannot be proposed here" testId="govern-unavailable">
          {loaded.why}
        </Notice>
      )}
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
    </Page>
  );
}
