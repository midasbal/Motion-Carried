import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { unsupportedNode } from "@motion-carried/core/node-range";

/** The guard `npm run app` runs before the compiler: plain JavaScript, so any Node can run it. */
const gate = (): string => {
  const scripts = (
    JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    }
  ).scripts;
  const app = scripts.app ?? "";
  assert.ok(app.startsWith("node -e '"), "the first step of npm run app is the guard");
  const body = app.slice("node -e '".length, app.indexOf("' && tsc -b"));
  assert.ok(app.indexOf("' && tsc -b") > 0, "the compiler runs after the guard, not before");
  return body;
};

const as = (version: string) =>
  spawnSync(
    process.execPath,
    ["-e", gate().replaceAll("process.versions.node", JSON.stringify(version))],
    { encoding: "utf8" },
  );

test("npm run app refuses Node 18 and Node 20 with the one sentence every other command uses, before the compiler runs", () => {
  for (const version of ["18.19.1", "20.0.0", "20.10.0", "22.12.9", "23.1.0", "25.0.0"]) {
    const r = as(version);
    assert.equal(r.status, 2, `${version}: ${r.stderr}`);
    assert.equal(r.stderr, `${unsupportedNode(version)}\n`, version);
  }
});

test("the guard lets the supported versions through without a word", () => {
  for (const version of ["22.13.0", "22.24.0", "24.0.0", "26.14.0"]) {
    const r = as(version);
    assert.equal(r.status, 0, `${version}: ${r.stderr}`);
    assert.equal(r.stderr, "");
  }
});

test("the guard is plain syntax that an old Node can parse: no newer language features", () => {
  assert.doesNotMatch(gate(), /\?\.|\?\?|=>\s*\{|\bawait\b|\bimport\b/);
});
