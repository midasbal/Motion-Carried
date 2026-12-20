import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readTreasuries, rememberTreasury, tryRememberTreasury } from "./treasuries.js";

const entry = { network: "testnet", address: "GABC", added: 1 };

/** A payees directory inside a scratch folder: the list sits inside it. */
function scratch(): { dir: string; list: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "carried-list-"));
  const dir = join(root, "payees");
  mkdirSync(dir);
  return {
    dir,
    list: join(dir, "treasuries.json"),
    done: () => rmSync(root, { recursive: true }),
  };
}

test("a list that is not JSON, not a list, too large or a directory is a plain error naming the file", () => {
  const s = scratch();
  try {
    for (const text of ["{ not json", '{"treasuries": 5}', '{"treasuries": [{"address": 1}]}']) {
      writeFileSync(s.list, text);
      assert.throws(
        () => readTreasuries(s.dir),
        (e) =>
          e instanceof Error && e.message.includes(s.list) && /could not be read/.test(e.message),
      );
    }
    writeFileSync(s.list, `{"treasuries": [], "pad": "${"x".repeat(1024 * 1024)}"}`);
    assert.throws(() => readTreasuries(s.dir), /far larger than such a list/);
    rmSync(s.list);
    mkdirSync(s.list);
    assert.throws(
      () => readTreasuries(s.dir),
      (e) => e instanceof Error && e.message.includes(s.list),
    );
  } finally {
    s.done();
  }
});

test("a list that cannot be read is never written over, and the failure is reported, not thrown", () => {
  const s = scratch();
  try {
    writeFileSync(s.list, "{ broken by hand");
    const why = tryRememberTreasury(s.dir, entry);
    assert.match(why ?? "", /could not be read/);
    assert.equal(readFileSync(s.list, "utf8"), "{ broken by hand");
    rmSync(s.list);
    assert.equal(tryRememberTreasury(s.dir, entry), undefined);
    rememberTreasury(s.dir, { ...entry, name: "grants" });
    assert.deepEqual(readTreasuries(s.dir), [{ ...entry, name: "grants" }]);
  } finally {
    s.done();
  }
});

test("a named directory never reads or writes a list outside it; the default directory still reads the list kept one level above it", () => {
  const root = mkdtempSync(join(tmpdir(), "carried-list-"));
  const prior = process.env.CARRIED_PAYEES_DIR;
  try {
    const named = join(root, "named");
    writeFileSync(join(root, "treasuries.json"), JSON.stringify({ treasuries: [entry] }));
    assert.deepEqual(readTreasuries(named), []);
    rememberTreasury(named, { ...entry, address: "GNAMED" });
    assert.equal(
      JSON.parse(readFileSync(join(named, "treasuries.json"), "utf8")).treasuries.length,
      1,
    );

    const home = join(root, "home", "payees");
    process.env.CARRIED_PAYEES_DIR = home;
    mkdirSync(join(root, "home"));
    writeFileSync(join(root, "home", "treasuries.json"), JSON.stringify({ treasuries: [entry] }));
    assert.equal(readTreasuries(home).length, 1);
    rememberTreasury(home, { ...entry, address: "GSECOND" });
    assert.equal(readTreasuries(home).length, 2);
    assert.ok(
      JSON.parse(readFileSync(join(home, "treasuries.json"), "utf8")).treasuries.length === 2,
    );
  } finally {
    if (prior === undefined) delete process.env.CARRIED_PAYEES_DIR;
    else process.env.CARRIED_PAYEES_DIR = prior;
    rmSync(root, { recursive: true });
  }
});
