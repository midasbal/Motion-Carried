import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "./main.js";

const main = fileURLToPath(new URL("./main.js", import.meta.url));
const env = (dir: string) => ({ PATH: process.env.PATH ?? "", HOME: dir });

test("a command ends when it is done even though the parent keeps the pipe it wrote the passphrase to open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "carried-exit-"));
  try {
    const child = spawn(
      process.execPath,
      [main, "key", "new", "zed", "--passphrase-stdin", "--keys-dir", dir],
      { env: env(dir), stdio: ["pipe", "pipe", "pipe"] },
    );
    child.stdin.write("a passphrase long enough to be taken\n");
    const done = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(-1);
      }, 20_000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(done, 0, "the program stayed alive with its input open");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reader that closes the output early does not turn the rest into a crash", () => {
  const r = spawnSync("sh", ["-c", `"${process.execPath}" "${main}" help | true`], {
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8",
  });
  assert.doesNotMatch(r.stderr, /EPIPE|Unhandled|at .*io\.js/);
});

test("a word the command has no place for is refused with a usage error, and the command does nothing", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    out: (t: string) => void out.push(t),
    err: (t: string) => void err.push(t),
    terminal: undefined,
    stdinLine: async () => {
      throw new Error("no input");
    },
  };
  for (const argv of [
    ["key", "show", "alice", "extra", "args"],
    ["cancel", "a".repeat(64), "b".repeat(64)],
    ["approve", "a".repeat(64), "b".repeat(64)],
  ]) {
    err.length = 0;
    assert.equal(await run(argv, io, { PATH: "" }), 2, argv.join(" "));
    assert.match(err.join(""), /Unexpected "/, argv.join(" "));
  }
});
