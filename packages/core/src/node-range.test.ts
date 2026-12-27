import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NODE_RANGE, nodeSupported, refuseUnsupportedNode, unsupportedNode } from "./node-range.js";

const root = (file: string): string =>
  readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");

test("Node 22.13 or newer in the 22 line, Node 24 and Node 26 are supported, nothing else is claimed", () => {
  for (const v of ["22.13.0", "22.24.0", "22.99.1", "24.0.0", "24.23.0", "26.0.0", "26.14.0"]) {
    assert.equal(nodeSupported(v), true, v);
    assert.equal(unsupportedNode(v), undefined, v);
  }
  for (const v of ["18.20.0", "20.19.0", "22.12.9", "23.5.0", "25.0.0", "27.0.0", "garbage", ""]) {
    assert.equal(nodeSupported(v), false, v);
  }
});

test("an unsupported Node gets one plain sentence naming the range, .nvmrc and what it runs on", () => {
  const said = unsupportedNode("27.1.0") ?? "";
  assert.match(
    said,
    /Motion Carried runs on Node 22\.13 or newer in the 22 line, Node 24 or Node 26/,
  );
  assert.match(said, /\.nvmrc names 22/);
  assert.match(said, /this is Node 27\.1\.0/);
  assert.match(said, /node --version/);
  assert.equal(said.includes("\n"), false);
});

test("a start on an unsupported Node writes that sentence and exits with the status of a refused command, a supported one does nothing", () => {
  const written: string[] = [];
  const exits: number[] = [];
  refuseUnsupportedNode(
    "25.1.0",
    (t) => written.push(t),
    (c) => exits.push(c),
  );
  assert.deepEqual(exits, [2]);
  assert.equal(written.length, 1);
  assert.match(written[0] ?? "", /this is Node 25\.1\.0/);
  refuseUnsupportedNode(
    "24.23.0",
    (t) => written.push(t),
    (c) => exits.push(c),
  );
  assert.deepEqual(exits, [2]);
  assert.equal(written.length, 1);
});

test("package.json's engines say the same range, and .nvmrc names a Node inside it", () => {
  const engines = (JSON.parse(root("package.json")) as { engines: { node: string } }).engines;
  assert.equal(engines.node, NODE_RANGE);
  const nvmrc = root(".nvmrc").trim();
  assert.equal(nodeSupported(nvmrc.includes(".") ? nvmrc : `${nvmrc}.99.0`), true);
});
