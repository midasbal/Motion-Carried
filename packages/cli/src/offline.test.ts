import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COMMANDS } from "./commands/registry.js";
import type { Io } from "./io.js";
import { run } from "./main.js";
import { offlineCommandNames } from "./offline.js";

function quiet(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => {
        throw new Error("Standard input has no more lines");
      },
    },
  };
}

const withDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), "carried-offline-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("--offline is a global option: the example in the treasury list help runs", async () => {
  await withDir(async (dir) => {
    const help = quiet();
    assert.equal(await run(["help", "treasury", "list"], help.io), 0);
    assert.match(help.out.join(""), /--offline/);
    assert.match(help.out.join(""), /carried treasury list --offline/);
    const r = quiet();
    assert.equal(await run(["treasury", "list", "--offline", "--payees-dir", dir], r.io), 0);
    assert.doesNotMatch(r.err.join(""), /Unknown option/);
  });
});

test("every command that needs a network refuses --offline in one sentence naming it", async () => {
  const needing = COMMANDS.filter((c) => !offlineCommandNames().includes(c.name));
  assert.ok(needing.length > 20);
  for (const c of needing) {
    const r = quiet();
    assert.equal(await run([...c.name.split(" "), "--offline"], r.io), 2, c.name);
    assert.equal(
      r.err.join(""),
      `carried ${c.name} needs the network, and --offline forbids that: run it again without --offline.\n`,
      c.name,
    );
  }
});

test("the commands named as working offline exist and are not refused", async () => {
  const names = COMMANDS.map((c) => c.name);
  for (const n of offlineCommandNames()) assert.ok(names.includes(n), `${n} is a command`);
  await withDir(async (dir) => {
    const payees = ["--payees-dir", join(dir, "payees")];
    const treasury = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
    for (const argv of [
      ["payee", "list", "--treasury", treasury, ...payees],
      ["key", "list", "--keys-dir", join(dir, "keys")],
      ["treasury", "list", ...payees],
    ]) {
      const r = quiet();
      assert.equal(
        await run([...argv, "--offline"], r.io),
        0,
        `${argv.join(" ")}: ${r.err.join("")}`,
      );
    }
  });
});

test("an option that reaches the network is refused offline, and the rest of the command is not", async () => {
  const r = quiet();
  assert.equal(await run(["key", "new", "alice", "--fund", "--offline"], r.io), 2);
  assert.equal(
    r.err.join(""),
    "carried key new --fund needs the network, and --offline forbids that: run it again without --offline.\n",
  );
  const id = quiet();
  assert.equal(await run(["verify", "a".repeat(64), "--offline"], id.io), 2);
  assert.match(id.err.join(""), /proposal id is read from a pool.*give a proposal file/);
});

test("a group name alone lists its commands, and help for a group does too", async () => {
  for (const group of [
    "key",
    "treasury",
    "treasury create",
    "govern",
    "audit",
    "payee",
    "webhook",
  ]) {
    const bare = quiet();
    assert.equal(await run(group.split(" "), bare.io), 2, group);
    const lines = bare.err.join("");
    assert.match(lines, new RegExp(`^carried ${group} has these commands:`), group);
    assert.match(lines, new RegExp(`\\n  ${group} `), group);
    const asked = quiet();
    assert.equal(await run(["help", ...group.split(" ")], asked.io), 0, group);
    assert.equal(asked.out.join(""), lines, group);
    const flagged = quiet();
    assert.equal(await run([...group.split(" "), "--help"], flagged.io), 0, group);
    assert.equal(flagged.out.join(""), asked.out.join(""), group);
  }
  const typo = quiet();
  assert.equal(await run(["key", "nope"], typo.io), 2);
  assert.match(typo.err.join(""), /^"key nope" is not a command\. carried key has these commands/);
});

test("an option before the command says where options go, and an unknown command stays a usage error", async () => {
  const early = quiet();
  assert.equal(await run(["--json", "verify", "x"], early.io), 2);
  assert.match(early.out.join(""), /options go after the command/);
  const nope = quiet();
  assert.equal(await run(["help", "nope"], nope.io), 2);
  assert.match(nope.err.join(""), /"nope" is not a command/);
});
