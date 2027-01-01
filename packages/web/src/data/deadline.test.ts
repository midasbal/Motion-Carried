import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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

test("the still-waiting line names who is slow, says nothing was sent only for a read, and leaves Try again to its button", () => {
  assert.equal(
    stillWaitingText("the proposal from the pool", 12),
    "The pool is slow to answer (12 s). Nothing was sent. It may still answer.",
  );
  assert.equal(
    stillWaitingText("the chain and the pool", 12),
    "The chain and the pool are slow to answer (12 s). Nothing was sent. It may still answer.",
  );
  const send = stillWaitingText("the pool", 12, true);
  assert.equal(send, "The pool is slow to answer (12 s). It may still answer.");
  assert.doesNotMatch(send, /Try again|Nothing was sent/);
});

test("every loader a page calls is wired to the time limit: inside useAsync or withDeadline, never awaited bare", () => {
  const dir = new URL("../../../src/pages/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".tsx"));
  assert.ok(files.length > 10, "the pages are found");
  let calls = 0;
  for (const file of files) {
    const text = readFileSync(new URL(file, dir), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const m of text.matchAll(/\b(load[A-Z]\w*)\(/g)) {
      // The signer kit is this page's own code, loaded from its own origin: it is no read of the chain or the pool.
      if (m[1] === "loadKit") continue;
      calls += 1;
      const before = text.slice(0, m.index);
      const at = Math.max(before.lastIndexOf("useAsync("), before.lastIndexOf("withDeadline("));
      const between = at < 0 ? ";" : before.slice(at);
      assert.ok(!between.includes(";"), `${file}: ${m[1]} is called outside the time limit`);
    }
  }
  assert.ok(
    calls >= 20,
    `only ${calls} loader calls were found: the scan is not reading the pages`,
  );
});
