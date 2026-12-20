import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { cliMain, poolMain, repoPath, repoRoot, rootOf } from "./repo.js";

test("a repository in a folder with a space or an accented letter resolves to its real path", () => {
  const url = pathToFileURL("/tmp/Hackathon Projects/Motion Carried é/scripts/dist/live/story.js");
  // What a URL's pathname keeps: percent escapes that name no folder.
  assert.match(new URL(".", url).pathname, /%20/);
  assert.equal(rootOf(url), "/tmp/Hackathon Projects/Motion Carried é");
  assert.ok(!rootOf(url).includes("%"));
});

test("the root of a real clone under such a path is a folder that exists and holds its files", () => {
  const base = mkdtempSync(join(tmpdir(), "carried root é "));
  try {
    const live = join(base, "scripts", "dist", "live");
    mkdirSync(live, { recursive: true });
    writeFileSync(join(base, "package.json"), "{}");
    const file = join(live, "demo.js");
    writeFileSync(file, "");
    const root = rootOf(pathToFileURL(file));
    assert.equal(root, base);
    assert.ok(existsSync(join(root, "package.json")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("this repository's own paths are the files the live checks start", () => {
  assert.ok(existsSync(join(repoRoot, "package.json")));
  assert.equal(repoPath("contracts", "Cargo.toml"), join(repoRoot, "contracts", "Cargo.toml"));
  assert.ok(existsSync(cliMain), "the carried program is built");
  assert.ok(existsSync(poolMain), "the pool is built");
});
