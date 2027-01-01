import type { ReactElement } from "react";
import { type ProposalPage, stageOfPage, statusShown } from "../data/proposal.js";
import {
  approverName,
  checkBand,
  endedNotice,
  labelOf,
  leadOf,
  shortenAddresses,
  statusLine,
  timelineOf,
  titleOf,
} from "../data/proposal-words.js";
import { exampleReasonFor, isExampleTreasury } from "../data/reference.js";
import { utcMinute } from "../data/text.js";
import {
  ApprovalSlots,
  BackLink,
  Disclosure,
  KeyValue,
  Lifecycle,
  Notice,
  Page,
  PageHead,
  PageSection,
  ShortId,
  TextLink,
  Timeline,
} from "../design/kit/index.js";
import "../design/proposal-page.css";
import { ApproveSection } from "./approve.js";
import { ExecuteSection } from "./execute.js";
import { LifecycleSection } from "./lifecycle.js";
import { LyingPoolSection } from "./lying-pool.js";
import { keyed, Screen } from "./parts.js";
import type { Signing } from "./proposal-detail.js";

/**
 * The proposal page: one screen that says what the proposal does, whether the check on this device
 * agrees, who approved, and the one thing that can be done next; what happened to it, the facts
 * behind it and the command line's own commands come after, each closed until asked for.
 */
export function ProposalBody({
  page,
  signing,
  state,
}: {
  page: ProposalPage;
  signing: Signing;
  state: string;
}) {
  const example = isExampleTreasury(page.treasury);
  const status = statusShown(page, signing.later);
  const stage = stageOfPage(page, status);
  const have = page.approvals.length;
  const said = statusLine(page, stage, status, have);
  const ended = endedNotice(page, stage, status);
  const noun = page.purpose === "governance" ? "change" : "payout";
  const band = checkBand(page.shared.independent, noun);
  const revision = [
    page.status,
    page.approvals.length,
    page.chunks.map((c) => c.state).join(","),
  ].join(":");
  const landed = page.chunks.filter((c) => c.txHash !== undefined && c.explorer !== undefined);
  const expires =
    page.expiry.unit === "time"
      ? utcMinute(page.expiry.value)
      : `ledger ${page.expiry.value.toLocaleString("en-US")}`;

  const common = { app: signing.app, id: page.id, shared: page.shared, quiet: ended !== undefined };
  const sections: Record<"approve" | "execute" | "lifecycle", ReactElement> = {
    approve: (
      <ApproveSection
        key="approve"
        {...common}
        revision={revision}
        onChanged={signing.onChanged}
        exampleTreasury={page.treasury}
        everyChunkRun={page.everyChunkRun}
        noun={noun}
      />
    ),
    execute: (
      <ExecuteSection key="execute" {...common} onChanged={() => signing.onChanged()} noun={noun} />
    ),
    lifecycle: (
      <LifecycleSection
        key="lifecycle"
        {...common}
        revision={revision}
        onChanged={() => signing.onChanged()}
        exampleTreasury={page.treasury}
      />
    ),
  };
  // The one action open to the person goes first: approving while it collects, carrying it out once it has every approval.
  const order =
    stage === "approved"
      ? (["execute", "approve", "lifecycle"] as const)
      : (["approve", "execute", "lifecycle"] as const);

  const actLead = example
    ? "This is the example treasury: you can read everything here, and nothing needs a signer."
    : ended !== undefined
      ? "Nothing is left to do on this page."
      : stage === "approved"
        ? "It has every approval it needs. Anyone may carry it out: the account that signs only pays the fee."
        : "Your device has already checked what you would approve. Approve it with your passkey, or leave it to the other signers.";

  return (
    <Page
      state={state}
      testId="proposal"
      head={
        <PageHead
          back={
            <BackLink
              address={page.treasury}
              {...(example ? { name: "the example treasury" } : {})}
            />
          }
          label={labelOf(page)}
          title={titleOf(page)}
          lead={leadOf(page)}
          status={said.text}
          tone={said.tone}
        />
      }
      side={
        <PageSection title="Check it yourself">
          <ul className="pp-links">
            <li>
              <TextLink href="/verify">Check this fingerprint on Verify</TextLink>
            </li>
            <li>
              <TextLink href={`/treasury/${encodeURIComponent(page.treasury)}`}>
                Open the treasury
              </TextLink>
            </li>
            {landed.map((c) => (
              <li key={c.number}>
                <a href={c.explorer} rel="noreferrer noopener" target="_blank">
                  Stellar's record, step {c.number}
                </a>
              </li>
            ))}
          </ul>
        </PageSection>
      }
    >
      <Lifecycle
        stage={stage}
        purpose={page.purpose === "governance" ? "governance" : "payout"}
        wasApproved={page.wasApproved}
        testId="lifecycle-band"
      />

      {ended !== undefined && (
        <Notice tone={ended.tone} title={ended.title} testId="ended">
          {ended.text}
        </Notice>
      )}

      {page.held.length > 0 && (
        <Notice tone="warning" title="On hold for now" testId="held">
          <ul data-state="held">
            {keyed(page.held).map(({ key, line }) => (
              <li key={key}>{line}</li>
            ))}
          </ul>
          <p>The approvals are kept; the hold lifts by itself once the cause is gone.</p>
        </Notice>
      )}

      <section className="pg-sec pp-band" aria-label="What this device checked">
        <Notice tone={band.tone} title={band.title} testId="check-band">
          <p>{band.text}</p>
          <p className="pp-print">
            Fingerprint <ShortId value={page.id} label="proposal fingerprint" head={8} tail={4} />
          </p>
        </Notice>
        <Disclosure summary="How we know" testId="how-we-know">
          <p data-testid="independent">{page.independent}</p>
          <p data-testid="recomputed">{page.recomputed}</p>
          <ul data-testid="independent-coverage">
            {keyed(page.independentCoverage).map(({ key, line }) => (
              <li key={key}>{line}</li>
            ))}
          </ul>
          <p data-testid="independent-scope">{page.independentScope}</p>
        </Disclosure>
      </section>

      <PageSection
        title={page.purpose === "governance" ? "What it changes" : "What it pays"}
        testId="what-it-does"
      >
        <ul data-testid="what-is-paid" className="pp-sentences">
          {keyed(page.sentences).map(({ key, line }) => (
            <li key={key}>{shortenAddresses(line)}</li>
          ))}
          {page.moreSentences > 0 && (
            <li>and {page.moreSentences} more, in all the details below</li>
          )}
        </ul>
      </PageSection>

      <PageSection title="Approvals">
        {page.needed === undefined && stage === "done" ? (
          <p>
            {have} approval{have === 1 ? " was" : "s were"} given before it was paid.
          </p>
        ) : page.needed === undefined ? (
          <p>
            {have === 0 ? "No approvals yet." : `${have} approval${have === 1 ? "" : "s"} so far.`}{" "}
            The treasury's rules could not be read here, so how many it needs is not shown.
          </p>
        ) : (
          <ApprovalSlots
            testId="approval-slots"
            need={page.needed}
            have={page.approvals.map((a) => ({ who: approverName(a.signer) }))}
          />
        )}
      </PageSection>

      <PageSection title="What you can do" lead={actLead} id="act" testId="act">
        {example ? (
          <Notice tone="info" title="A read only example" testId="approve-example-note">
            <p data-testid="approve-example">{exampleReasonFor(page.treasury)}</p>
            <p>
              To try what needs a signer, <TextLink href="/create">Make your own</TextLink>.
            </p>
          </Notice>
        ) : (
          order.map((k) => sections[k])
        )}
      </PageSection>

      <PageSection title="The facts">
        <KeyValue
          items={[
            {
              key: "Fingerprint",
              value: <ShortId value={page.id} label="proposal fingerprint" head={8} tail={4} />,
            },
            {
              key: "Treasury",
              value: (
                <ShortId
                  value={page.treasury}
                  label="treasury address"
                  href={`/treasury/${encodeURIComponent(page.treasury)}`}
                />
              ),
            },
            {
              key: "Proposed by",
              value: <ShortId value={page.creator} label="proposer address" copy={false} />,
            },
            { key: "Created", value: utcMinute(page.createdAt) },
            { key: "Runs out", value: expires },
            {
              key: "Approvals",
              value:
                page.needed === undefined
                  ? `${have}`
                  : `${Math.min(have, page.needed)} of ${page.needed}`,
            },
          ]}
        />
      </PageSection>

      {page.history.length > 0 && (
        <PageSection title="What happened to it">
          <Timeline label="What happened to this proposal" items={timelineOf(page.history)} />
        </PageSection>
      )}

      {page.verified && (
        <PageSection title="Try to fool this device">
          <LyingPoolSection app={signing.app} held={page.verified} />
        </PageSection>
      )}

      <Disclosure summary="All the details, for checking" testId="proposal-details">
        <p data-testid="status">Status: {statusShown(page, signing.later)}</p>
        <p>Source: {page.source}</p>
        <Screen testid="decode" text={page.decode} />
        {page.notes.length > 0 && (
          <ul data-testid="notes">
            {keyed(page.notes).map(({ key, line }) => (
              <li key={key}>{line}</li>
            ))}
          </ul>
        )}
        <h3>Steps</h3>
        <ul data-testid="chunks">
          {page.chunks.map((c) => (
            <li key={c.number}>
              Step {c.number}: {c.state}
              {c.txHash && c.explorer && (
                <>
                  , transaction{" "}
                  <a href={c.explorer} rel="noreferrer noopener" target="_blank">
                    {c.txHash}
                  </a>
                </>
              )}
            </li>
          ))}
        </ul>
        <h3>Approvals</h3>
        {page.approvals.length === 0 && <p>No approvals yet.</p>}
        <ul data-testid="approvals">
          {page.approvals.map((a) => (
            <li key={a.id}>
              {a.signer}: {a.chunks} step{a.chunks === 1 ? "" : "s"}
              {a.counts ? `, counts: ${a.counts}` : ""}
              {a.ran ? `, ${a.ran}` : ""}
              {a.revived ? " (revived)" : ""}
            </li>
          ))}
        </ul>
      </Disclosure>

      <CommandLine />
    </Page>
  );
}

/** What only the command line does, at the end and closed: the page keeps its honesty without the clutter. */
function CommandLine() {
  return (
    <Disclosure summary="Sign with another tool, or on the command line" testId="command-note">
      <p>
        Command line only, by design: approving with a key kept on your machine (
        <code>carried approve --key</code>), signing offline (<code>carried sign</code>), a wallet
        link for a classic proposal (<code>carried sep7</code>) and moving a proposal with its
        approvals to another pool (<code>carried export</code>, <code>carried import</code>). The
        README lists all of them, and the{" "}
        <TextLink href="/docs/command-line">command line docs</TextLink> give each command in full.
      </p>
    </Disclosure>
  );
}
