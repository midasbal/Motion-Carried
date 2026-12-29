import type { AppEnv } from "../data/env.js";
import { type LaterStatus, type ProposalPage, statusShown } from "../data/proposal.js";
import { isExampleTreasury } from "../data/reference.js";
import { Link } from "../router.js";
import { ApproveSection } from "./approve.js";
import { ExecuteSection } from "./execute.js";
import { LifecycleSection } from "./lifecycle.js";
import { LyingPoolSection } from "./lying-pool.js";
import { CommandNote, ExampleBanner, keyed, Screen } from "./parts.js";

/**
 * What the proposal page adds to the screen: the signing sections, which read the proposal again
 * when `onChanged` is called (with the status the pool answered, when the change gave one, so the
 * status line is the newest read before the page has been read again).
 */
export interface Signing {
  readonly app: AppEnv;
  readonly onChanged: (status?: string) => void;
  /** A status learned after this page was read; shown only while it is about this very page. */
  readonly later?: LaterStatus;
}

/**
 * A verified proposal: what it does in one plain sentence first, with the independent check beside
 * it, then the facts behind them under "Details", then the signing sections, and the command line's
 * own commands last.
 */
export function ProposalDetail({
  page,
  withLink,
  signing,
}: {
  page: ProposalPage;
  withLink?: boolean;
  signing?: Signing;
}) {
  const revision = [
    page.status,
    page.approvals.length,
    page.chunks.map((c) => c.state).join(","),
  ].join(":");
  const example = isExampleTreasury(page.treasury);
  return (
    <article>
      <h2>Proposal {page.shortId}</h2>
      {example && <ExampleBanner address={page.treasury} />}
      <ul data-testid="what-is-paid">
        {keyed(page.sentences).map(({ key, line }) => (
          <li key={key}>{line}</li>
        ))}
        {page.moreSentences > 0 && <li>and {page.moreSentences} more, in the details below</li>}
      </ul>
      <p data-testid="independent">{page.independent}</p>
      <p data-testid="status">Status: {statusShown(page, signing?.later)}</p>
      {page.held.length > 0 && (
        <ul data-testid="held" data-state="held">
          {keyed(page.held).map(({ key, line }) => (
            <li key={key}>{line}</li>
          ))}
        </ul>
      )}
      {withLink && (
        <p>
          <Link href={`/proposal/${page.id}`}>Open the proposal page</Link>
        </p>
      )}
      <details data-testid="proposal-details">
        <summary>Details</summary>
        <p>Source: {page.source}</p>
        <p>
          Treasury:{" "}
          <Link href={`/treasury/${encodeURIComponent(page.treasury)}`}>{page.treasury}</Link>
        </p>
        <Screen testid="decode" text={page.decode} />
        <p data-testid="recomputed">{page.recomputed}</p>
        <ul data-testid="independent-coverage">
          {keyed(page.independentCoverage).map(({ key, line }) => (
            <li key={key}>{line}</li>
          ))}
        </ul>
        <p data-testid="independent-scope">{page.independentScope}</p>
        {page.notes.length > 0 && (
          <ul data-testid="notes">
            {keyed(page.notes).map(({ key, line }) => (
              <li key={key}>{line}</li>
            ))}
          </ul>
        )}
        <h3>Chunks</h3>
        <ul data-testid="chunks">
          {page.chunks.map((c) => (
            <li key={c.number}>
              Chunk {c.number}: {c.state}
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
              {a.signer}: {a.chunks} chunk{a.chunks === 1 ? "" : "s"}
              {a.counts ? `, counts: ${a.counts}` : ""}
              {a.ran ? `, ${a.ran}` : ""}
              {a.revived ? " (revived)" : ""}
            </li>
          ))}
        </ul>
      </details>
      {signing && page.verified && <LyingPoolSection app={signing.app} held={page.verified} />}
      {signing && (
        <>
          <h2>Sign and send</h2>
          <ApproveSection
            app={signing.app}
            id={page.id}
            revision={revision}
            shared={page.shared}
            onChanged={signing.onChanged}
            example={example}
            exampleTreasury={page.treasury}
            everyChunkRun={page.everyChunkRun}
          />
          <ExecuteSection
            app={signing.app}
            id={page.id}
            shared={page.shared}
            onChanged={signing.onChanged}
          />
          <LifecycleSection
            app={signing.app}
            id={page.id}
            revision={revision}
            shared={page.shared}
            onChanged={signing.onChanged}
            example={example}
            exampleTreasury={page.treasury}
          />
        </>
      )}
      <CommandNote>
        approving with a key kept on your machine (<code>carried approve --key</code>), signing
        offline (<code>carried sign</code>), a wallet link for a classic proposal (
        <code>carried sep7</code>) and moving a proposal with its approvals to another pool (
        <code>carried export</code>, <code>carried import</code>).
      </CommandNote>
    </article>
  );
}
