import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { repoPath } from "./live/repo.js";

/** A Stellar secret seed: an S followed by 55 base32 characters. */
const SEED = /\bS[A-Z2-7]{55}\b/;

function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "target" || name === ".git")
        continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|json|rs|md|toml|yml|yaml|html|css|sh)$/.test(name)) out.push(path);
    }
  };
  walk(repoPath());
  return out;
}

test("no file of the repository holds a secret seed", () => {
  const holding = sources()
    .filter((path) => SEED.test(readFileSync(path, "utf8")))
    .map((path) => relative(repoPath(), path));
  assert.deepEqual(holding, [], "a secret seed is written into these files");
});
