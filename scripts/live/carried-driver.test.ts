import assert from "node:assert/strict";
import { test } from "node:test";
import { carried, keystoreAs, LIVE_PASSPHRASE, text, txsOf } from "./carried-driver.js";

test("a command that outlives its time limit is stopped and the failure names the command and the time", async () => {
  await assert.rejects(
    carried(["treasury", "list", "--json"], { timeoutMs: 1 }),
    /`carried treasury list --json` did not finish in 0.001 s and was stopped/,
  );
});

test("a command that finishes in time is returned with its output and its JSON", async () => {
  const r = await carried(["--version", "--json"]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.length > 0);
});

test("signing as a keystore key puts the passphrase on standard input and names the directory", () => {
  const as = keystoreAs("/keys");
  assert.deepEqual(as("ann"), {
    args: ["--key", "ann", "--passphrase-stdin", "--keys-dir", "/keys"],
    stdin: [LIVE_PASSPHRASE],
  });
  assert.deepEqual(as("ben", "/other").args.slice(-2), ["--keys-dir", "/other"]);
});

test("a run's text reads standard error first, and its chunks list their hashes", () => {
  const run = { code: 0, stdout: "out", stderr: "err", json: {} };
  assert.equal(text(run), "err\nout");
  assert.deepEqual(txsOf({ chunks: [{ txHash: "a" }, { txHash: "" }, {}, { txHash: "b" }] }), [
    "a",
    "b",
  ]);
  assert.deepEqual(txsOf({}), []);
});
