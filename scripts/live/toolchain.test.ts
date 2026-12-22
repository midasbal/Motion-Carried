import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { BATCH_WASM_HASHES } from "@motion-carried/core";
import { repoPath } from "./repo.js";
import { type Recorded, readRecorded, toolchainSkip, versionIn } from "./toolchain.js";

const recorded: Recorded = {
  sha256: "00",
  builtWith: { rustc: "1.100.1", stellar: "30.0.1", target: "wasm32v1-none", command: "x" },
};
const here = { rustc: "1.100.1", stellar: "30.0.1", targetInstalled: true };

test("versions are read from what the tools print", () => {
  assert.equal(versionIn("rustc 1.100.1 (20ddd0171 2026-11-25)"), "1.100.1");
  assert.equal(versionIn("stellar 30.0.1 (f2a7b74)\nstellar-xdr 30.0.0"), "30.0.1");
  assert.equal(versionIn("command not found"), undefined);
});

test("the byte comparison is made only on the toolchain that built the file", () => {
  assert.equal(toolchainSkip(recorded, here), undefined);
});

test("another compiler, another CLI, a missing target or a missing tool skips with the reason and says the hash checks still hold", () => {
  assert.match(
    toolchainSkip(recorded, { ...here, rustc: "1.92.0" }) ?? "",
    /built with rustc 1\.100\.1 and stellar 30\.0\.1, this machine has rustc 1\.92\.0 and stellar 30\.0\.1.*still checked/,
  );
  assert.match(toolchainSkip(recorded, { ...here, stellar: "25.0.0" }) ?? "", /stellar 25\.0\.0/);
  assert.match(
    toolchainSkip(recorded, { ...here, targetInstalled: false }) ?? "",
    /rustup target add wasm32v1-none/,
  );
  assert.match(
    toolchainSkip(recorded, { rustc: undefined, stellar: "30.0.1", targetInstalled: true }) ?? "",
    /no Rust and Stellar CLI/,
  );
});

test("the recorded toolchain belongs to the shipped file, which is the one the registry pins", () => {
  const file = readFileSync(repoPath("contracts", "artifacts", "motion_carried_batch.wasm"));
  const record = readRecorded(
    repoPath("contracts", "artifacts", "motion_carried_batch.toolchain.json"),
  );
  const hash = createHash("sha256").update(file).digest("hex");
  assert.equal(record.sha256, hash);
  assert.ok(BATCH_WASM_HASHES.includes(hash));
  assert.match(record.builtWith.rustc, /^\d+\.\d+\.\d+$/);
});

test("the shipped contract files are plain files, not executable", () => {
  for (const name of [
    "digest_check.wasm",
    "motion_carried_batch.wasm",
    "motion_carried_standing_order.wasm",
  ]) {
    const mode = statSync(repoPath("contracts", "artifacts", name)).mode & 0o777;
    assert.equal(mode & 0o111, 0, `${name} has mode ${mode.toString(8)}`);
  }
});

test("the shipped contract files carry no local path or user name in their strings, and the policy file is the recorded one", () => {
  for (const name of [
    "digest_check.wasm",
    "motion_carried_batch.wasm",
    "motion_carried_standing_order.wasm",
  ]) {
    const text = readFileSync(repoPath("contracts", "artifacts", name)).toString("latin1");
    const strings = text.match(/[\x20-\x7e]{4,}/g) ?? [];
    const leaks = strings.filter((s) =>
      /\/root|\/home\/|\/Users\/|full-orbit|\.cargo|rustup/.test(s),
    );
    assert.deepEqual(leaks, [], name);
  }
  const policy = readFileSync(
    repoPath("contracts", "artifacts", "motion_carried_standing_order.wasm"),
  );
  const record = readRecorded(
    repoPath("contracts", "artifacts", "motion_carried_standing_order.toolchain.json"),
  );
  assert.equal(createHash("sha256").update(policy).digest("hex"), record.sha256);
  assert.equal(policy.length, 15_567);
});
