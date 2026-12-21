import assert from "node:assert/strict";
import { test } from "node:test";
import { proposalFromFixture } from "../fixtures.js";
import { openProposal } from "./lifecycle.js";
import { newProposal, type Proposal } from "./model.js";
import { approvedText, delegateIsSigner, nextChunkStanding, standingLine } from "./standing.js";

const NOW = 1_800_000_000;

function smart(): Proposal {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  return openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: "GAAAA",
      createdAt: NOW,
      chunks: [proposal],
    }),
    NOW,
  );
}

test("without the treasury's state the next chunk is not known to be ready, and the words name what runs it", () => {
  const p = smart();
  const standing = nextChunkStanding(p, undefined, "the Execute button");
  assert.equal(standing.nextChunkReady, false);
  assert.equal(standing.next, 1);
  assert.match(standing.why ?? "", /could not be read/);
  assert.match(standingLine(standing, "the Execute button"), /^Chunk 1 cannot run yet: /);
  assert.equal(
    standingLine({ nextChunkReady: true, next: 2 }, "carried execute"),
    "Chunk 2 can run now: carried execute runs it.",
  );
  assert.equal(
    standingLine({ nextChunkReady: false, next: null }, "carried execute"),
    "Every chunk has run.",
  );
});

test("the sentence after an approval counts signers and says what comes next", () => {
  const p = smart();
  const text = approvedText(p, { nextChunkReady: true, next: 1 }, "carried execute");
  assert.equal(
    text,
    `Approved. The proposal is ${p.status}; 0 signers have approved. Chunk 1 can run now: carried execute runs it.`,
  );
  assert.match(
    approvedText(p, { nextChunkReady: true, next: 1 }, "x", "Took in 2 approvals."),
    /^Took in 2 approvals\. /,
  );
});

test("a delegated signer cannot be judged without the rules, and then the pool and the chain decide", () => {
  assert.equal(delegateIsSigner(smart(), undefined, "GANYONE"), true);
});
