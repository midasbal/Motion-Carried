import assert from "node:assert/strict";
import { test } from "node:test";
import { type Look, waitUntilReady } from "./run.js";

/** A wait on a clock that moves only when it pauses. */
function waiting(looks: readonly (Look | Error)[], seconds: number) {
  let at = 0;
  let n = 0;
  const said: string[] = [];
  return {
    said,
    run: () =>
      waitUntilReady({
        look: async () => {
          const next = looks[Math.min(n++, looks.length - 1)] as Look | Error;
          if (next instanceof Error) throw next;
          return next;
        },
        now: () => at,
        pause: async (ms) => {
          at += ms / 1000;
        },
        seconds,
        every: 10,
        report: (why) => said.push(why),
      }),
  };
}

test("the wait goes on through a failed look and ends when the proposal is ready", async () => {
  const w = waiting([{ why: "1 of 2" }, new Error("no answer"), { ready: true }], 100);
  assert.deepEqual(await w.run(), { outcome: "ready" });
  assert.deepEqual(w.said, ["1 of 2", "it could not be read (no answer)"]);
});

test("the wait is bounded, says each reason once and reports a proposal finished elsewhere", async () => {
  const late = waiting([{ why: "1 of 2" }], 25);
  assert.deepEqual(await late.run(), { outcome: "timeout", why: "1 of 2" });
  assert.deepEqual(late.said, ["1 of 2"]);
  assert.deepEqual(await waiting([{ done: "executed" }], 25).run(), {
    outcome: "done",
    status: "executed",
  });
});
