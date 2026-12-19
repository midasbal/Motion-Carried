import assert from "node:assert/strict";
import { test } from "node:test";
import { claimResults, setupResults } from "./claims.js";
import { Lane, recordLanes } from "./story-lanes.js";
import { Skip } from "./support.js";

const quiet = (): void => {};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Two lanes whose steps finish in the order given by the delays. */
async function run(smartDelay: number, classicDelay: number): Promise<Lane[]> {
  const smart = new Lane("smart", quiet);
  const classic = new Lane("classic", quiet);
  await Promise.all([
    (async () => {
      await smart.step("smart one", async () => {
        await sleep(smartDelay);
        return "ok";
      });
      await smart.setup("smart setup", async () => "made");
      await smart.refusal(
        "smart two",
        async () => {
          await sleep(smartDelay);
          throw new Error("Not enough signers approved");
        },
        /Not enough signers/,
      );
    })(),
    (async () => {
      await classic.step("classic one", async () => {
        await sleep(classicDelay);
        return "ok";
      });
      await classic.step("classic two", async () => {
        throw new Skip("no tool");
      });
    })(),
  ]);
  return [smart, classic];
}

const ids = (set: string): string[] =>
  claimResults()
    .filter((r) => r.set === set)
    .map((r) => `${r.id} ${r.sentence} ${r.status}`);

test("claim ids and titles come out in the same order whichever lane finishes first", async () => {
  recordLanes("lanes-a", await run(40, 1));
  recordLanes("lanes-b", await run(1, 40));
  const strip = (s: string, set: string): string => s.replace(set, "x");
  assert.deepEqual(
    ids("lanes-a").map((s) => strip(s, "lanes-a")),
    ids("lanes-b").map((s) => strip(s, "lanes-b")),
  );
  assert.deepEqual(ids("lanes-a"), [
    "lanes-a.01 smart one PASS",
    "lanes-a.03 smart two PASS",
    "lanes-a.04 classic one PASS",
    "lanes-a.05 classic two SKIP",
  ]);
  // The setup step took number 2 and is not a claim.
  assert.equal(setupResults().filter((r) => r.set === "lanes-a").length, 1);
});

test("a lane runs a check once, retries only a read-only one, and keeps a failure as a FAIL", async () => {
  const lane = new Lane("t", quiet);
  let sends = 0;
  await lane.step("sends", async () => {
    sends++;
    throw new Error("fetch failed");
  });
  let reads = 0;
  await lane.step(
    "reads",
    async () => {
      reads++;
      if (reads === 1) throw new Error("fetch failed");
      return "ok";
    },
    { retry: "read-only" },
  );
  assert.equal(sends, 1);
  assert.equal(reads, 2);
  assert.deepEqual(
    lane.entries.map((e) => (e.kind === "claim" ? e.status : "setup")),
    ["FAIL", "PASS"],
  );
});

test("a failed setup is kept as a failed setup, and the lane goes on", async () => {
  const lane = new Lane("t", quiet);
  assert.equal(
    await lane.setup("breaks", async () => {
      throw new Error("no");
    }),
    false,
  );
  assert.equal(lane.entries[0]?.kind, "setup");
  assert.equal((lane.entries[0] as { ok: boolean }).ok, false);
});
