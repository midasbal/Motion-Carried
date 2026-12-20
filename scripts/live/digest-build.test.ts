import assert from "node:assert/strict";
import { test } from "node:test";
import { type BuildTools, ensureDigestCheck } from "./digest-build.js";

function tools(over: Partial<{ built: boolean[]; cargo: boolean; status: number | null }>): {
  t: BuildTools;
  said: string[];
  built: () => number;
} {
  const said: string[] = [];
  const builtAnswers = [...(over.built ?? [false])];
  let builds = 0;
  let clock = 0;
  return {
    said,
    built: () => builds,
    t: {
      built: () => builtAnswers.shift() ?? builtAnswers[0] ?? false,
      hasCargo: () => over.cargo ?? true,
      build: () => {
        builds++;
        clock += 74_000;
        return over.status ?? 0;
      },
      say: (line) => said.push(line),
      now: () => clock,
    },
  };
}

test("a build that is already there is left alone and nothing is said", () => {
  const { t, said, built } = tools({ built: [true] });
  assert.deepEqual(ensureDigestCheck(true, t), { built: true });
  assert.equal(built(), 0);
  assert.deepEqual(said, []);
});

test("the build is announced before it starts, timed apart, and reported when it is done", () => {
  const { t, said, built } = tools({ built: [false, true] });
  const state = ensureDigestCheck(true, t);
  assert.deepEqual(state, { built: true, seconds: 74 });
  assert.equal(built(), 1);
  assert.match(
    said[0] ?? "",
    /Building the independent digest check, first time only\. This can take a few minutes; skip it with --no-digest-build/,
  );
  assert.match(said[1] ?? "", /Built the independent digest check in 74 s/);
});

test("--no-digest-build builds nothing and says why the check is not there", () => {
  const { t, said, built } = tools({});
  const state = ensureDigestCheck(false, t);
  assert.equal(state.built, false);
  assert.match(state.reason ?? "", /--no-digest-build/);
  assert.equal(built(), 0);
  assert.match(said.join(" "), /Not building/);
});

test("without Rust nothing is built and the reason is the missing toolchain", () => {
  const { t, built } = tools({ cargo: false });
  const state = ensureDigestCheck(true, t);
  assert.deepEqual(state, { built: false, reason: "no Rust toolchain here" });
  assert.equal(built(), 0);
});

test("a failed build is one line and a reason, never a crash", () => {
  const { t, said } = tools({ status: 101 });
  const state = ensureDigestCheck(true, t);
  assert.equal(state.built, false);
  assert.equal(state.reason, "its build failed");
  assert.match(
    said.at(-1) ?? "",
    /The build failed, so the independent digest check is reported as SKIP\./,
  );
});

test("a build that exits 0 but leaves no program is a failed build", () => {
  const { t } = tools({ built: [false, false], status: 0 });
  assert.equal(ensureDigestCheck(true, t).built, false);
});
