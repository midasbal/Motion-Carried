import assert from "node:assert/strict";
import { test } from "node:test";
import { CALL_DEADLINE_MS, DidNotAnswer, withDeadline } from "./deadline.js";
import { stillWaitingText } from "./text.js";

test("a call that never answers is abandoned with one sentence that names what did not answer", async () => {
  const never = (): Promise<string> => new Promise(() => undefined);
  await assert.rejects(
    withDeadline("the chain and the pool", never, 30),
    (e) =>
      e instanceof DidNotAnswer &&
      /^The chain and the pool did not answer within 0 seconds, so this step was stopped\. Nothing was sent\. Try again\.$/.test(
        e.message,
      ),
  );
});

test("the limit is about a minute, an answer in time passes and a failure is the call's own", async () => {
  assert.equal(CALL_DEADLINE_MS, 60_000);
  assert.equal(await withDeadline("x", async () => "ok", 1000), "ok");
  await assert.rejects(
    withDeadline("x", async () => Promise.reject(new Error("the node said no")), 1000),
    /the node said no/,
  );
});

test("an answer that comes after the limit is ignored, and progress restarts the clock", async () => {
  let late: (v: string) => void = () => undefined;
  const slow = new Promise<string>((r) => {
    late = r;
  });
  const waited = withDeadline("a read", () => slow, 20);
  await assert.rejects(waited, DidNotAnswer);
  late("too late");
  const steady = await withDeadline(
    "a read",
    async (alive) => {
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 15));
        alive();
      }
      return "done";
    },
    40,
  );
  assert.equal(steady, "done");
});

test("the still-waiting line offers Try again only for a step that sends nothing", () => {
  const read = stillWaitingText("the chain", 12, false, true);
  assert.match(
    read,
    /Nothing was sent\..*Try again starts the same step again.*stopped and says so/,
  );
  const send = stillWaitingText("the pool", 12, true);
  assert.doesNotMatch(send, /Try again|Nothing was sent/);
});
