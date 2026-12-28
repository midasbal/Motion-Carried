import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NODE_RANGE_TEXT } from "@motion-carried/core/node-range";
import { countFunded } from "./funded-count.js";
import {
  BASELINE_PRICES,
  NEEDS,
  PLAN,
  PLAN_CEILING,
  planFor,
  planTotal,
  SIZE_XLM,
  STANDALONE,
  sizeXlm,
} from "./plan.js";
import { STORY_NEEDS, STORY_SPENDS_XLM, storyHeader } from "./story-plan.js";

test("the story's planned accounts are the funded() calls in story.ts", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../live/story.ts", import.meta.url)),
    "utf8",
  );
  const { counted, unsettled } = countFunded(source);
  assert.deepEqual(unsettled, []);
  assert.deepEqual(counted, STORY_NEEDS);
  assert.deepEqual(planFor(["story"]), STORY_NEEDS);
  assert.equal(NEEDS.story, STORY_NEEDS);
});

test("the story asks for little and runs only when named", () => {
  assert.ok(planTotal(STORY_NEEDS) <= 2 * SIZE_XLM.creator);
  assert.ok(planTotal(STORY_NEEDS) <= PLAN_CEILING);
  // A full run leaves the story out, so its account is not in the full plan.
  assert.equal(
    planTotal(PLAN),
    planTotal(planFor(Object.keys(NEEDS).filter((n) => !STANDALONE.includes(n)))),
  );
});

test("the story's one account covers what it hands out and, at any price, the creation and its extension", () => {
  const handedOut = Object.values(STORY_SPENDS_XLM).reduce((a, b) => a + b, 0);
  assert.equal(handedOut, 29);
  assert.ok(
    handedOut + 20 <= SIZE_XLM.creator,
    "20 XLM are kept for the fees of what the story does",
  );
  for (const prices of [BASELINE_PRICES, { deploy: 293.2, rent: 72 }]) {
    // What the creation plan printed for a creation with a backup key: about 0.93 XLM for each unit
    // of the deploy factor and 9 for each unit of the rent factor for the extension.
    const needed = handedOut + 0.93 * 1.1 * prices.deploy + 9 * prices.rent;
    assert.ok(sizeXlm("creator", prices) >= needed, `at ${prices.deploy} and ${prices.rent}`);
  }
});

test("the header opens the table with the run time, the faucet calls and the requirements", () => {
  const lines = storyHeader({
    seconds: 301,
    prefundSeconds: 12.4,
    faucet: { fallbacks: 0, direct: 0 },
    digest: { built: true, seconds: 74 },
    toolSkips: 0,
    poolBuild: "4f9c2ab",
  });
  assert.ok(lines.some((l) => l === "The pool in this run reports build 4f9c2ab."));
  assert.match(
    lines[0] ?? "",
    /^Run time: 5 min 1 s from the first faucet call to the last claim \(12 s of it/,
  );
  assert.match(lines[1] ?? "", /^Faucet calls: 1 \(1 for the root account\)\.$/);
  // The supported Node lines are said as the one place that guards them states them.
  assert.ok(lines.some((l) => l.startsWith(`Needs: ${NODE_RANGE_TEXT}, and internet access`)));
  assert.ok(!lines.some((l) => /Needs: Node 22 and/.test(l)));
  assert.ok(lines.some((l) => /same time/.test(l)));
  assert.ok(lines.some((l) => /is built here, so that check ran/.test(l)));
  const without = storyHeader({
    seconds: 60,
    prefundSeconds: 5,
    faucet: { fallbacks: 1, direct: 0 },
    digest: { built: false, reason: "no Rust toolchain here" },
    toolSkips: 2,
  });
  assert.ok(without.some((l) => /started from this checkout and reports no build id/.test(l)));
  assert.match(
    without[1] ?? "",
    /2 \(1 for the root account, 1 for accounts the plan did not cover\)/,
  );
  assert.ok(
    without.some((l) =>
      /not built here \(no Rust toolchain here\), so that check is reported as SKIP/.test(l),
    ),
  );
  assert.ok(lines.includes("No claim was skipped for a missing tool."));
  assert.ok(lines.some((l) => /digest check \(74 s\) is not counted/.test(l)));
  assert.ok(without.some((l) => /^2 claims were skipped because a tool is missing here/.test(l)));
});
