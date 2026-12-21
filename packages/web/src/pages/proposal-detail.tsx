import type { ProposalPage } from "../data/proposal.js";
import { Link } from "../router.js";
import { Screen } from "./parts.js";

/** A verified proposal: the command line's own screen first, then the same facts as lists. */
export function ProposalDetail({ page, withLink }: { page: ProposalPage; withLink?: boolean }) {
  return (
    <article>
      <h2>Proposal {page.shortId}</h2>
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
      <p data-testid="recomputed">{page.recomputed}</p>
      <p data-testid="independent">{page.independent}</p>
      {page.notes.length > 0 && (
        <ul data-testid="notes">
          {page.notes.map((n) => (
            <li key={n}>{n}</li>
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
          <li key={a.signer}>
            {a.signer}: {a.chunks} chunk{a.chunks === 1 ? "" : "s"}
            {a.counts ? `, counts: ${a.counts}` : ""}
            {a.revived ? " (revived)" : ""}
          </li>
        ))}
      </ul>
    </article>
  );
}
