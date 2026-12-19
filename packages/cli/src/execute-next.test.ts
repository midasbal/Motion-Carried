import assert from "node:assert/strict";
import { test } from "node:test";
import { createClassicPayout, openProposal, type Proposal, TESTNET } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import { describeNextRun, execute } from "./commands/execute.js";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";

const NOW = 1_800_000_000;
const io: Io = {
  out: () => undefined,
  err: () => undefined,
  terminal: undefined,
  stdinLine: async () => {
    throw new Error("no input");
  },
};

function classicProposal(): Proposal {
  return openProposal(
    createClassicPayout({
      account: Keypair.random().publicKey(),
      creator: Keypair.random().publicKey(),
      accountSequence: "100",
      lines: [{ to: Keypair.random().publicKey(), amount: "1" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    }),
    NOW,
  );
}

/** A proposal with the given chunk states, enough for the report (only index, state and hash are read). */
const withStates = (states: readonly string[], hashes: readonly string[] = []): Proposal =>
  ({
    id: "ab".repeat(32),
    chunks: states.map((state, index) => ({
      index,
      state,
      ...(hashes[index] ? { txHash: hashes[index] } : {}),
    })),
  }) as unknown as Proposal;

test("execute --next on a classic proposal is refused with a plain reason, before anything is asked or sent", async () => {
  const p = classicProposal();
  const ctx = makeContext(
    { pool: "http://pool.test" },
    io,
    {},
    {
      now: () => NOW,
      client: () =>
        ({
          fetch: async () => ({
            proposal: p,
            proof: { kind: "approval", signer: "x" },
            version: 1,
          }),
        }) as never,
    },
  );
  await assert.rejects(
    execute.run({ positionals: [p.id], options: { next: true, key: "k" } } as never, ctx),
    (e: unknown) => e instanceof UsageError && /--next is for a smart treasury/.test(e.message),
  );
});

test("execute --next names the chunk that ran and what is left", () => {
  const before = withStates(["ready", "ready", "ready"]);
  const afterFirst = withStates(["executed", "ready", "ready"], ["h1"]);
  const d = describeNextRun(before, afterFirst);
  assert.equal(d.ran, 0);
  assert.equal(d.left, 2);
  assert.match(d.text, /Ran chunk 1 of 3 \(h1\)\. 2 of 3 chunks still to run/);
  const last = describeNextRun(
    afterFirst,
    withStates(["executed", "executed", "executed"], ["h1", "h2", "h3"]),
  );
  assert.equal(last.ran, 1, "the first chunk that newly shows as executed is named");
  const done = describeNextRun(
    withStates(["executed", "ready"]),
    withStates(["executed", "executed"], ["a", "b"]),
  );
  assert.equal(done.ran, 1);
  assert.match(done.text, /That was the last chunk: the proposal is done/);
  const none = describeNextRun(before, before);
  assert.equal(none.ran, undefined);
  assert.match(none.text, /No chunk ran\. 3 of 3 still to run/);
});
