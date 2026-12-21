import type { PoolClient } from "../pool/client.js";
import { whyText } from "../text.js";
import type { Proposal } from "./model.js";

/**
 * Tells the pool about the chunks a run saw land. The pool checks the chain itself, so this is a
 * hint that makes it look now; a chunk the pool already shows as executed when the run began is
 * never reported again, and a failed report never changes the outcome of the run.
 */
export interface ExecutionReporter {
  /** Call with every new version of the proposal; each chunk that newly shows as landed is reported. */
  note(q: Proposal): void;
  /** Wait for every report to be answered. */
  finish(): Promise<{ readonly recorded: readonly string[]; readonly errors: readonly string[] }>;
}

/** How many times a "still pending" answer is asked again, three seconds apart. */
const ASKS_AGAIN = 4;
const PENDING_PAUSE_MS = 3000;

export function executionReporter(
  client: Pick<PoolClient, "recordExecution">,
  started: Proposal,
  pause: (ms: number) => Promise<void>,
  onLanded?: (chunk: number, txHash: string) => void,
): ExecutionReporter {
  const seen = new Set<string>(
    started.chunks.filter((c) => c.state === "executed").map((c) => `${c.index}:${c.state}`),
  );
  const recorded: string[] = [];
  const errors: string[] = [];
  let queue: Promise<void> = Promise.resolve();
  return {
    note(q) {
      for (const c of q.chunks) {
        const tx = c.txHash;
        if (!tx || c.state !== "executed") continue;
        const k = `${c.index}:${c.state}`;
        if (seen.has(k)) continue;
        seen.add(k);
        onLanded?.(c.index, tx);
        queue = queue.then(async () => {
          try {
            let r = await client.recordExecution(started.id, c.index, tx);
            for (let again = 0; again < ASKS_AGAIN && r.state === "pending"; again++) {
              await pause(PENDING_PAUSE_MS);
              r = await client.recordExecution(started.id, c.index, tx);
            }
            recorded.push(`chunk ${c.index + 1}: pool says ${r.state}`);
          } catch (e) {
            errors.push(`chunk ${c.index + 1}: ${whyText(e)}`);
          }
        });
      }
    },
    async finish() {
      await queue;
      return { recorded, errors };
    },
  };
}
