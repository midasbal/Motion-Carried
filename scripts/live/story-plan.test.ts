import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NEEDS, PLAN, PLAN_CEILING, planFor, planTotal, SIZE_XLM, type Size } from "./plan.js";
import { STORY_NEEDS, storyHeader } from "./story-plan.js";

test("the story's planned accounts are the funded() calls in story.ts", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../live/story.ts", import.meta.url)),
    "utf8",
  );
  const counted: Record<Size, number> = { small: 0, standard: 0, medium: 0, large: 0 };
  for (const m of source.matchAll(/\bfunded\(\s*(?:"(small|standard|medium|large)")?\s*\)/g))
    counted[(m[1] ?? "small") as Size]++;
  assert.deepEqual(counted, STORY_NEEDS);
  assert.deepEqual(planFor(["story"]), STORY_NEEDS);
  assert.equal(NEEDS.story, STORY_NEEDS);
});

test("the story asks for little and runs only when named", () => {
  assert.ok(planTotal(STORY_NEEDS) <= 3 * SIZE_XLM.small);
  assert.ok(planTotal(STORY_NEEDS) <= PLAN_CEILING);
  // A full run leaves the story out, so its account is not in the full plan.
  assert.equal(
    planTotal(PLAN),
    planTotal(planFor(Object.keys(NEEDS).filter((n) => n !== "story"))),
  );
});

test("the header opens the table with the run time, the faucet calls and the requirements", () => {
  const lines = storyHeader({
    seconds: 301,
    prefundSeconds: 12.4,
    faucet: { fallbacks: 0, direct: 0 },
    rustBuilt: true,
  });
  assert.match(
    lines[0] ?? "",
    /^Run time: 5 min 1 s from the first faucet call to the last claim \(12 s of it/,
  );
  assert.match(lines[1] ?? "", /^Faucet calls: 1 \(1 for the root account\)\.$/);
  assert.ok(lines.some((l) => /Node 22 and internet access/.test(l)));
  assert.ok(lines.some((l) => /same time/.test(l)));
  assert.ok(lines.some((l) => /is built here, so that check ran/.test(l)));
  const without = storyHeader({
    seconds: 60,
    prefundSeconds: 5,
    faucet: { fallbacks: 1, direct: 0 },
    rustBuilt: false,
  });
  assert.match(
    without[1] ?? "",
    /2 \(1 for the root account, 1 for accounts the plan did not cover\)/,
  );
  assert.ok(without.some((l) => /not built here, so that check is reported as SKIP/.test(l)));
});
