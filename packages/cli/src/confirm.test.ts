import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageError } from "./args.js";
import { type ActionSummary, confirmAction, Declined } from "./confirm.js";
import type { Io } from "./io.js";

function io(answers: string[] | undefined): { io: Io; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    io: {
      out: () => {},
      err: () => {},
      stdinLine: async () => "",
      terminal: answers
        ? {
            async ask(prompt) {
              asked.push(prompt);
              return answers.shift() ?? "";
            },
          }
        : undefined,
    },
  };
}

const routine: ActionSummary = {
  verb: "approve",
  token: "abc123def456",
  governance: false,
  question: "Sign?",
};
const governance: ActionSummary = {
  ...routine,
  verb: "execute",
  governance: true,
  reasons: ["it moves funds"],
};

test("a routine action asks y/N; yes passes, anything else stops", async () => {
  await confirmAction(routine, {}, io(["y"]).io);
  await confirmAction(routine, {}, io(["YES"]).io);
  await assert.rejects(() => confirmAction(routine, {}, io(["n"]).io), Declined);
  await assert.rejects(() => confirmAction(routine, {}, io([""]).io), Declined);
});

test("--yes answers a routine action without asking, and never a governance action", async () => {
  const t = io(["y"]);
  await confirmAction(routine, { yes: true }, t.io);
  assert.equal(t.asked.length, 0);
  await assert.rejects(
    () => confirmAction(governance, { yes: true }, io(["y"]).io),
    /--yes is not accepted/,
  );
});

test("a governance action needs its short id typed on a terminal", async () => {
  const t = io(["abc123def456"]);
  await confirmAction(governance, {}, t.io);
  assert.match(t.asked[0] ?? "", /Type abc123def456 to execute/);
  await assert.rejects(() => confirmAction(governance, {}, io(["y"]).io), Declined);
  await assert.rejects(() => confirmAction(governance, {}, io(["abc123def45"]).io), Declined);
});

test("--expect is the only unattended way for governance, and it must match what was recomputed", async () => {
  await confirmAction(governance, { expect: "abc123def456" }, io(undefined).io);
  await assert.rejects(
    () => confirmAction(governance, { expect: "ffffffffffff" }, io(undefined).io),
    /does not match/,
  );
  await confirmAction(routine, { expect: "abc123def456" }, io(undefined).io);
});

test("with no terminal and no flag nothing is signed", async () => {
  await assert.rejects(() => confirmAction(routine, {}, io(undefined).io), UsageError);
  await assert.rejects(
    () => confirmAction(governance, {}, io(undefined).io),
    /--expect abc123def456/,
  );
});
