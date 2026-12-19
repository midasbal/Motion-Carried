import assert from "node:assert/strict";
import { test } from "node:test";
import { beginSet, claimResults, setupResults } from "./claims.js";
import { observed, refusal, setup, step } from "./support.js";

const dropped = (): Error => new Error("fetch failed");

/** The results of one set, by claim sentence. */
const of = (set: string) => claimResults().filter((r) => r.set === set);

test("a failing money step is run once: a dropped request after a send is never retried", async () => {
  beginSet("once-money");
  let calls = 0;
  await step("pays and then the answer is lost", async () => {
    calls++;
    throw dropped();
  });
  assert.equal(calls, 1);
  assert.equal(of("once-money")[0]?.status, "FAIL");
});

test("a check marked as a read-only retryable one gets one more try after a dropped request", async () => {
  beginSet("once-read");
  let calls = 0;
  await step(
    "reads twice",
    async () => {
      calls++;
      if (calls === 1) throw dropped();
      return "ok";
    },
    { retry: "read-only" },
  );
  assert.equal(calls, 2);
  assert.equal(of("once-read")[0]?.status, "PASS");
  // A real failure is not retried even then.
  let real = 0;
  await step(
    "reads once",
    async () => {
      real++;
      throw new Error("the books do not prove");
    },
    { retry: "read-only" },
  );
  assert.equal(real, 1);
});

test("an experiment and a setup step run once too, and a refusal fails on a dropped request without a retry", async () => {
  beginSet("once-others");
  let a = 0;
  await observed("experiment", async () => {
    a++;
    throw dropped();
  });
  let s = 0;
  const made = await setup("setup", async () => {
    s++;
    throw dropped();
  });
  let r = 0;
  await refusal(
    "a refusal",
    async () => {
      r++;
      throw dropped();
    },
    /refused/,
  );
  assert.deepEqual([a, s, r], [1, 1, 1]);
  assert.equal(made, false);
  assert.equal(of("once-others")[1]?.status, "FAIL");
  assert.match(of("once-others")[1]?.evidence.note ?? "", /network failed/);
  assert.equal(setupResults().filter((x) => x.set === "once-others" && !x.ok).length, 1);

  beginSet("once-refusal-read");
  let reads = 0;
  await refusal(
    "a refused simulation",
    async () => {
      reads++;
      if (reads === 1) throw dropped();
      throw new Error("Not enough signers approved");
    },
    /Not enough signers/,
    { retry: "read-only" },
  );
  assert.equal(reads, 2);
  assert.equal(of("once-refusal-read")[0]?.status, "PASS");
});
