import assert from "node:assert/strict";
import { test } from "node:test";
import { listOf, remoteDatabase, setting, wholeNumber } from "./settings.js";

test("a numeric setting must be a whole number, so a typo stops the start instead of removing a limit", () => {
  assert.equal(wholeNumber("POOL_TRUSTED_HOPS", "2", 0), 2);
  assert.equal(wholeNumber("POOL_TRUSTED_HOPS", "0", 0), 0);
  for (const bad of ["", " ", "two", "1.5", "-1", "1e3x", "NaN", "Infinity"]) {
    assert.throws(
      () => wholeNumber("POOL_TRUSTED_HOPS", bad, 0),
      /POOL_TRUSTED_HOPS must be a whole number of at least 0/,
      `"${bad}" is refused`,
    );
  }
  assert.throws(() => wholeNumber("POOL_DB_CONNECTIONS", "0", 1), /at least 1/);
  assert.equal(setting({}, "PORT", 0, 8787), 8787);
  assert.equal(setting({ PORT: "9000" }, "PORT", 0, 8787), 9000);
  assert.throws(() => setting({ PORT: "x" }, "PORT", 0, 8787), /PORT must be a whole number/);
});

test("a list setting drops blanks and spaces; an unset one is absent", () => {
  assert.deepEqual(listOf("a, b ,,c,"), ["a", "b", "c"]);
  assert.deepEqual(listOf(""), []);
  assert.equal(listOf(undefined), undefined);
});

test("a database on this machine is a local check, any other is hosted", () => {
  assert.equal(remoteDatabase(undefined), false);
  assert.equal(remoteDatabase("postgres://u:p@localhost:5432/x"), false);
  assert.equal(remoteDatabase("postgres://u:p@127.0.0.1/x"), false);
  assert.equal(remoteDatabase("postgres://u:p@db.internal.example/x"), true);
  assert.equal(remoteDatabase("not a url"), true);
});
