import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { repoPath } from "./live/repo.js";

/** A Stellar secret seed: an S followed by 55 base32 characters. */
const SEED = /\bS[A-Z2-7]{55}\b/;

/** The kinds of file a seed could be written into: code, scripts, data, text and environment files. */
const isScanned = (name: string): boolean =>
  /\.(ts|tsx|js|mjs|cjs|json|rs|md|toml|yml|yaml|html|css|sh|txt|env)$/.test(name) ||
  /^\.env/.test(name);

function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "target" || name === ".git")
        continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (isScanned(name)) out.push(path);
    }
  };
  walk(repoPath());
  return out;
}

test("the scan reads scripts, text and environment files as well as source", () => {
  for (const name of ["a.ts", "a.js", "a.mjs", "a.cjs", "a.txt", "a.env", ".env", ".env.local"]) {
    assert.ok(isScanned(name), `${name} is not scanned`);
  }
  assert.equal(isScanned("logo.png"), false);
  assert.ok(sources().length > 100, "the walk finds the repository's files");
});

test("no file of the repository holds a secret seed", () => {
  const holding = sources()
    .filter((path) => SEED.test(readFileSync(path, "utf8")))
    .map((path) => relative(repoPath(), path));
  assert.deepEqual(holding, [], "a secret seed is written into these files");
});
