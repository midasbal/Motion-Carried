import assert from "node:assert/strict";
import { test } from "node:test";
import { Skip } from "./support.js";
import {
  requireShell,
  requireTerminal,
  shellReason,
  skipForTooling,
  terminalReason,
  toolingSkips,
} from "./tooling.js";

test("only util-linux script counts as a pseudo-terminal tool; the BSD one and a missing one do not", () => {
  assert.equal(terminalReason({ status: 0, stdout: "script from util-linux 2.39.3\n" }), undefined);
  assert.match(terminalReason({ status: 1, stdout: "" }) ?? "", /needs util-linux `script`/);
  assert.match(
    terminalReason({ status: 0, stdout: "usage: script [-aeFkqr] [-t time]" }) ?? "",
    /util-linux/,
  );
  assert.match(terminalReason({ status: null, stdout: "" }) ?? "", /not here/);
});

test("the shell probe needs sh and sed to do their one small job", () => {
  assert.equal(shellReason({ status: 0, stdout: "xb\n" }), undefined);
  assert.match(shellReason({ status: 0, stdout: "ab\n" }) ?? "", /POSIX shell with sed/);
  assert.match(shellReason({ status: 127, stdout: "" }) ?? "", /POSIX shell with sed/);
});

test("a claim that needs a missing tool is a SKIP and is counted", () => {
  const before = toolingSkips();
  assert.throws(() => skipForTooling("no tool"), Skip);
  assert.equal(toolingSkips(), before + 1);
});

test("on this machine the probes either let the claim run or skip it with a sentence", () => {
  for (const need of [requireTerminal, requireShell]) {
    try {
      need();
    } catch (e) {
      assert.ok(e instanceof Skip);
      assert.ok(e.message.length > 20);
    }
  }
});
