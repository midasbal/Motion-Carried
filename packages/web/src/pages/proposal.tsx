import { useState } from "react";
import { announceGuide } from "../data/guide.js";
import { type LaterStatus, loadProposal } from "../data/proposal.js";
import { ProposalDetail } from "./proposal-detail.js";
import type { PageProps } from "./props.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

export function ProposalPageView({ app, params }: PageProps) {
  const id = params.id ?? "";
  const load = useAsync(`proposal:${id}`, () => loadProposal(app, id));
  const [later, setLater] = useState<LaterStatus | undefined>();
  const shown = load.phase === "ready" && load.value.found ? load.value.page : undefined;
  return (
    <main data-state={load.phase}>
      <h1>Proposal</h1>
      {load.phase === "loading" && <p>Loading...</p>}
      {load.phase === "loading" && (
        <StillWaiting active what="the proposal from the pool" onRetry={load.retry} />
      )}
      {load.phase === "error" && (
        <>
          <p role="alert">{load.error}</p>
          <p>
            <Retry onRetry={load.retry} />
          </p>
        </>
      )}
      {load.phase === "ready" && !load.value.found && <p role="alert">{load.value.message}</p>}
      {load.phase === "ready" && load.value.found && (
        <ProposalDetail
          page={load.value.page}
          signing={{
            app,
            ...(later === undefined ? {} : { later }),
            onChanged: (status) => {
              if (status !== undefined && shown !== undefined) setLater({ status, on: shown });
              load.reload();
              announceGuide();
            },
          }}
        />
      )}
    </main>
  );
}
