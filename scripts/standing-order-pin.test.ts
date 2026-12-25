import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { STANDING_ORDER_WASM_BYTES, STANDING_ORDER_WASM_HASH } from "@motion-carried/core";

// scripts/dist/<this file>: two folders up is the repository.
const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const shipped = readFileSync(
  join(root, "contracts", "artifacts", "motion_carried_standing_order.wasm"),
);

test("the standing order policy file in the repository has exactly the hash and size the product pins", () => {
  assert.equal(createHash("sha256").update(shipped).digest("hex"), STANDING_ORDER_WASM_HASH);
  assert.equal(shipped.length, STANDING_ORDER_WASM_BYTES);
});
