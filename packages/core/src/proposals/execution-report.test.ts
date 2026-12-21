import assert from "node:assert/strict";
import { test } from "node:test";
import { proposalFromFixture } from "../fixtures.js";
import { executionReporter } from "./execution-report.js";
import { openProposal } from "./lifecycle.js";
import { newProposal, type Proposal } from "./model.js";

const NOW = 1_800_000_000;
const HASH = "ab".repeat(32);

function proposal(state: "pending" | "executed"): Proposal {
  const { proposal: chunk } = proposalFromFixture("smart-delegated.json");
  const p = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: "GAAAA",
      createdAt: NOW,
      chunks: [chunk],
    }),
    NOW,
  );
  return state === "pending"
    ? p
    : { ...p, chunks: p.chunks.map((c) => ({ ...c, state: "executed", txHash: HASH })) };
}

const answer = (state: "executed" | "failed" | "pending") =>
  ({ settled: state === "executed", state }) as never;

test("a chunk that newly landed is reported once, asking again while the pool says pending", async () => {
  const asked: string[] = [];
  const answers = [answer("pending"), answer("executed")];
  const waits: number[] = [];
  const reporter = executionReporter(
    {
      recordExecution: async (_id, chunk, hash) => {
        asked.push(`${chunk}:${hash}`);
        return answers.shift() ?? answer("executed");
      },
    },
    proposal("pending"),
    async (ms) => void waits.push(ms),
  );
  const landed: number[] = [];
  const again = executionReporter(
    { recordExecution: async () => answer("executed") },
    proposal("pending"),
    async () => undefined,
    (chunk) => landed.push(chunk),
  );
  again.note(proposal("executed"));
  again.note(proposal("executed"));
  assert.deepEqual(landed, [0], "told once per chunk");
  reporter.note(proposal("executed"));
  reporter.note(proposal("executed"));
  const done = await reporter.finish();
  assert.deepEqual(asked, [`0:${HASH}`, `0:${HASH}`]);
  assert.deepEqual(waits, [3000]);
  assert.deepEqual(done, { recorded: ["chunk 1: pool says executed"], errors: [] });
});

test("a chunk the pool already showed as executed is not reported, and a failed report is only said", async () => {
  const quiet = executionReporter(
    {
      recordExecution: async () => {
        throw new Error("never asked");
      },
    },
    proposal("executed"),
    async () => undefined,
  );
  quiet.note(proposal("executed"));
  assert.deepEqual(await quiet.finish(), { recorded: [], errors: [] });
  const failing = executionReporter(
    {
      recordExecution: async () => {
        throw new Error("the pool is down");
      },
    },
    proposal("pending"),
    async () => undefined,
  );
  failing.note(proposal("executed"));
  const done = await failing.finish();
  assert.deepEqual(done.recorded, []);
  assert.match(done.errors[0] ?? "", /^chunk 1: .*the pool is down/);
});
