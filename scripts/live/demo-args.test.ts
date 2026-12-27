import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, helpText, listText, nodeProblem, parseArgs, SETS } from "./demo-args.js";

const argv = (...a: string[]): string[] => ["node", "demo.js", ...a];

test("a Node outside the supported range is named in one sentence, one inside passes", () => {
  assert.equal(nodeProblem("22.13.0"), undefined);
  assert.equal(nodeProblem("22.24.0"), undefined);
  assert.equal(nodeProblem("24.1.0"), undefined);
  assert.match(nodeProblem("22.12.9") ?? "", /this is Node 22\.12\.9:/);
  assert.match(nodeProblem("20.19.0") ?? "", /this is Node 20\.19\.0:/);
  assert.equal(nodeProblem("26.14.0"), undefined);
  assert.match(nodeProblem("25.1.0") ?? "", /this is Node 25\.1\.0:/);
  assert.match(
    nodeProblem("18.0.0") ?? "",
    /Node 22\.13 or newer in the 22 line, Node 24 or Node 26/,
  );
});

test("with no option every set runs except the story, which runs only when named", () => {
  const p = parseArgs(argv());
  assert.equal(p.kind, "run");
  if (p.kind !== "run") return;
  assert.deepEqual(
    p.chosen.map((s) => s.name),
    SETS.filter((s) => !s.standalone).map((s) => s.name),
  );
  assert.equal(p.digestBuild, true);
  const story = parseArgs(argv("--only", "story", "--no-digest-build"));
  assert.equal(story.kind, "run");
  if (story.kind === "run") {
    assert.deepEqual(
      story.chosen.map((s) => s.name),
      ["story"],
    );
    assert.equal(story.digestBuild, false);
  }
});

test("--only and --from pick sets, and a typo is an error that lists the sets", () => {
  const some = parseArgs(argv("--only", "books,cli"));
  assert.ok(some.kind === "run" && some.chosen.map((s) => s.name).join() === "cli,books");
  const authority = parseArgs(argv("--only", "authority"));
  assert.ok(authority.kind === "run" && authority.chosen.map((s) => s.name).join() === "authority");
  const web = parseArgs(argv("--only", "web"));
  assert.ok(web.kind === "run" && web.chosen.map((s) => s.name).join() === "web");
  const webSign = parseArgs(argv("--only", "web-sign"));
  assert.ok(webSign.kind === "run" && webSign.chosen.map((s) => s.name).join() === "web-sign");
  const from = parseArgs(argv("--from", "health"));
  assert.ok(from.kind === "run" && from.chosen.map((s) => s.name).join() === "health,mainnet");
  for (const bad of [
    argv("--only", "boks"),
    argv("--from", "nope"),
    argv("--only", "story,books"),
    argv("--only"),
    argv("--from", "--only"),
    argv("--no-digest-bulid"),
  ]) {
    const p = parseArgs(bad);
    assert.equal(p.kind, "error", bad.join(" "));
  }
  const typo = parseArgs(argv("--only", "boks"));
  assert.ok(
    typo.kind === "error" && /No set named boks\. The sets are: transfers/.test(typo.message),
  );
  const flag = parseArgs(argv("--no-digest-bulid"));
  assert.ok(flag.kind === "error" && /No option --no-digest-bulid/.test(flag.message));
});

test("--help and --list answer before anything runs", () => {
  assert.equal(parseArgs(argv("--help")).kind, "help");
  assert.equal(parseArgs(argv("--list")).kind, "list");
  assert.match(listText(), /story .*\(only with --only story\)/);
});

test("the help names every exit status and the option that skips the build", () => {
  const help = helpText();
  for (const code of Object.values(EXIT)) assert.match(help, new RegExp(`^  ${code}  `, "m"));
  assert.match(help, /--no-digest-build/);
  assert.match(help, /cannot be reached/);
  assert.match(help, /missing, or archived and could not be restored/);
  assert.equal(EXIT.failed, 1, "a failed claim keeps exit status 1");
});
