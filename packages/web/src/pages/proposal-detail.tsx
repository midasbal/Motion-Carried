import type { AppEnv } from "../data/env.js";
import type { ProposalPage } from "../data/proposal.js";
import { isReferenceTreasury } from "../data/reference.js";
import { Link } from "../router.js";
import { ApproveSection } from "./approve.js";
import { ExecuteSection } from "./execute.js";
import { LifecycleSection } from "./lifecycle.js";
import { LyingPoolSection } from "./lying-pool.js";
import { CommandNote, ExampleBanner, keyed, Screen } from "./parts.js";

/** What the proposal page adds to the screen: the signing sections, which read the proposal again when `onChanged` is called. */
export interface Signing {
  readonly app: AppEnv;
  readonly onChanged: () => void;
}

/** A verified proposal: the command line's own screen first, then the same facts as lists. */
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
  const example = isReferenceTreasury(page.treasury);
  return (
    <article>
      <h2>Proposal {page.shortId}</h2>
      {example && <ExampleBanner />}
      <p>Source: {page.source}</p>
      <p>
        Treasury:{" "}
        <Link href={`/treasury/${encodeURIComponent(page.treasury)}`}>{page.treasury}</Link>
        {withLink && (
          <>
            {" "}
            <Link href={`/proposal/${page.id}`}>Open the proposal page</Link>
          </>
        )}
      </p>
      <p data-testid="status">Status: {page.status}</p>
      <Screen testid="decode" text={page.decode} />
      {page.held.length > 0 && (
        <ul data-testid="held" data-state="held">
          {keyed(page.held).map(({ key, line }) => (
            <li key={key}>{line}</li>
          ))}
        </ul>
      )}
      <p data-testid="recomputed">{page.recomputed}</p>
      <CommandNote>
        approving with a key kept on your machine (<code>carried approve --key</code>), signing
        offline (<code>carried sign</code>), a wallet link for a classic proposal (
        <code>carried sep7</code>) and moving a proposal with its approvals to another pool (
        <code>carried export</code>, <code>carried import</code>).
      </CommandNote>
      <p data-testid="independent">{page.independent}</p>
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
      {signing && page.verified && <LyingPoolSection app={signing.app} held={page.verified} />}
      {signing && (
        <>
          <h2>Sign and send</h2>
          <ApproveSection
            app={signing.app}
            id={page.id}
            revision={revision}
            onChanged={signing.onChanged}
            example={example}
            everyChunkRun={page.everyChunkRun}
          />
          <ExecuteSection
            app={signing.app}
            id={page.id}
            revision={revision}
            onChanged={signing.onChanged}
          />
          <LifecycleSection
            app={signing.app}
            id={page.id}
            revision={revision}
            onChanged={signing.onChanged}
            example={example}
          />
        </>
      )}
    </article>
  );
}
