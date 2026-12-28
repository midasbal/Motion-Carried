import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  carried,
  keystoreAs,
  LIVE_PASSPHRASE,
  PROGRESS_EVERY_MS,
  progressLine,
  text,
  txsOf,
} from "./carried-driver.js";
import { inClaim } from "./claims.js";

const here = fileURLToPath(import.meta.url);

/**
 * The child half of the terminal test below: it is started on a pseudo-terminal, so it has a
 * controlling terminal as a person at a keyboard does, and it runs one command through the driver.
 * `key import` is the smallest command that asks a question on the terminal when there is one:
 * with no terminal it answers at once that there is none to ask the secret on. It ends the process
 * before any test below is declared.
 */
async function terminalChild(): Promise<void> {
  const keys = mkdtempSync(join(tmpdir(), "driver-keys-"));
  const started = Date.now();
  let said: Record<string, unknown>;
  try {
    const r = await carried(
      ["key", "import", "probe", "--passphrase-stdin", "--keys-dir", keys, "--offline", "--json"],
      { stdin: ["a passphrase for this probe only"], timeoutMs: 15_000 },
    );
    said = { code: r.code, message: (r.json.error as { message?: string } | undefined)?.message };
  } catch (e) {
    said = { stopped: (e as Error).message };
  } finally {
    rmSync(keys, { recursive: true, force: true });
  }
  console.log(`RESULT ${JSON.stringify({ ...said, ms: Date.now() - started })}`);
  process.exit(0);
}

if (process.env.DRIVER_TERMINAL_CHILD === "1") await terminalChild();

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

const hasTerminalTool = (): boolean =>
  spawnSync("script", ["-qec", "true", "/dev/null"], { stdio: "ignore" }).status === 0;

test("a command the live checks start has no terminal to ask on, even when they are started from one", {
  skip: hasTerminalTool() ? false : "no pseudo-terminal tool (util-linux script) here",
}, () => {
  const run = spawnSync("script", ["-qec", `${process.execPath} ${here}`, "/dev/null"], {
    env: { ...process.env, DRIVER_TERMINAL_CHILD: "1" },
    encoding: "utf8",
    timeout: 60_000,
  });
  const line = /RESULT (\{.*\})/.exec(run.stdout)?.[1];
  assert.ok(line, `the child said nothing: ${run.stdout.slice(-300)}`);
  const said = JSON.parse(line) as { code?: number; message?: string; stopped?: string };
  assert.equal(said.stopped, undefined, `the command waited for the terminal: ${said.stopped}`);
  assert.equal(said.code, 2);
  assert.match(said.message ?? "", /no terminal to ask the secret on/);
});

test("a command that takes long says which claim it is for, what it runs and how long it has waited", async () => {
  assert.equal(PROGRESS_EVERY_MS, 60_000);
  assert.equal(
    progressLine("smart lane: it creates", "carried treasury create smart", 61),
    "still waiting after 61 s: smart lane: it creates | carried treasury create smart",
  );
  assert.equal(
    progressLine(undefined, "carried key list", 60),
    "still waiting after 60 s: carried key list",
  );
  // A claim sentence is cut, so a line stays one line.
  assert.ok(progressLine("x".repeat(300), "carried a", 60).length < 200);

  const said: string[] = [];
  const run = await inClaim("story lane: a claim", () =>
    carried(["--help"], { progressMs: 20, say: (l) => said.push(l) }),
  );
  assert.equal(run.code, 0);
  assert.ok(said.length > 0, "no line was printed while the command ran");
  assert.match(said[0] ?? "", /^still waiting after \d+ s: story lane: a claim \| carried --help$/);
  // Once it has ended, nothing more is printed.
  const after = said.length;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(said.length, after);
});
