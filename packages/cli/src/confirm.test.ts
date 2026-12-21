import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageError } from "./args.js";
import { type ActionSummary, confirmAction, Declined, requireTypedTail } from "./confirm.js";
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

test("--yes is refused when the decode carries any warning, and names each one", async () => {
  const warned: ActionSummary = {
    ...routine,
    warnings: ["unknown-token-transfer", "unrecognized-call"],
  };
  await assert.rejects(
    () => confirmAction(warned, { yes: true }, io(undefined).io),
    (e: Error) =>
      e instanceof UsageError &&
      /--yes is not accepted/.test(e.message) &&
      /unknown-token-transfer/.test(e.message) &&
      /unrecognized-call/.test(e.message) &&
      /--expect abc123def456/.test(e.message),
  );
  // A terminal still asks; --expect (the proposal named, after reading) goes through.
  await confirmAction(warned, {}, io(["y"]).io);
  await confirmAction(warned, { expect: "abc123def456" }, io(undefined).io);
  await confirmAction(routine, { yes: true }, io(undefined).io);
});

test("a payee the treasury has never paid needs the last 8 characters typed, in full view of the address", async () => {
  const payee = `G${"A".repeat(47)}BCDEFGH2`;
  const first: ActionSummary = { ...routine, firstPayees: [payee] };
  const right = io(["y", payee.slice(-8)]);
  await confirmAction(first, {}, right.io);
  assert.ok(right.asked[1]?.includes(payee), "the prompt shows the whole address");
  assert.match(right.asked[1] ?? "", /never paid this address/);
  await assert.rejects(() => confirmAction(first, {}, io(["y", "BCDEFGH3"]).io), Declined);
  await assert.rejects(() => confirmAction(first, {}, io(["y", ""]).io), Declined);
  // The question comes first: declining it asks nothing more.
  const declined = io(["n"]);
  await assert.rejects(() => confirmAction(first, {}, declined.io), Declined);
  assert.equal(declined.asked.length, 1);
  // A governance action asks for the id, then for each payee.
  const both = io(["abc123def456", payee.slice(-8)]);
  await confirmAction({ ...governance, firstPayees: [payee] }, {}, both.io);
  assert.equal(both.asked.length, 2);
});

test("requireTypedTail asks once per address and refuses with no terminal", async () => {
  const a = `G${"B".repeat(47)}ABCDEFGH`;
  const t = io([a.slice(-8)]);
  await requireTypedTail(t.io, [a, a]);
  assert.equal(t.asked.length, 1);
  await assert.rejects(() => requireTypedTail(io(undefined).io, [a]), /no terminal/);
  await requireTypedTail(io(undefined).io, []);
});

test("under --yes or --expect a first-time payee is named in a NOTE, and a terminal run adds none", async () => {
  const payee = `G${"A".repeat(47)}BCDEFGH2`;
  const other = `G${"B".repeat(47)}BCDEFGH2`;
  const capture = (): { io: Io; err: string[] } => {
    const err: string[] = [];
    const base = io(undefined).io;
    return { err, io: { ...base, err: (t: string) => void err.push(t) } };
  };
  const first: ActionSummary = {
    ...routine,
    firstPayees: [payee, other, payee],
    payeeNames: { [payee]: "Ana" },
  };
  const yes = capture();
  await confirmAction(first, { yes: true }, yes.io);
  const notes = yes.err.filter((l) => l.startsWith("NOTE"));
  assert.equal(notes.length, 2, "one per address, whole address each");
  assert.ok(notes[0]?.includes(payee) && notes[0].includes("Ana"));
  assert.ok(notes[1]?.includes(other) && !notes[1].includes("payee book"));
  const expect = capture();
  await confirmAction({ ...first, governance: true }, { expect: "abc123def456" }, expect.io);
  assert.equal(expect.err.filter((l) => l.startsWith("NOTE")).length, 2);
  // A refused --yes records nothing: nothing was signed.
  const refused = capture();
  await assert.rejects(() =>
    confirmAction({ ...first, governance: true }, { yes: true }, refused.io),
  );
  assert.equal(refused.err.length, 0);
  // A terminal run types the tail instead, and prints no note.
  const terminal = io(["y", payee.slice(-8), other.slice(-8)]);
  const seen: string[] = [];
  await confirmAction(first, {}, { ...terminal.io, err: (t: string) => void seen.push(t) });
  assert.equal(seen.length, 0);
});

test("for a proposal not drafted yet, the printed instruction names a code that is accepted", async () => {
  const drafted = { ...routine, plan: { code: "feedfacecafe", flags: "--fee 100" } };
  await assert.rejects(
    () => confirmAction(drafted, {}, io(undefined).io),
    /Add --fee 100 --expect feedfacecafe or --yes/,
  );
  await confirmAction(drafted, { expect: "feedfacecafe" }, io(undefined).io);
  await assert.rejects(
    () => confirmAction(drafted, { expect: "000000000000" }, io(undefined).io),
    /this is feedfacecafe/,
  );
});
