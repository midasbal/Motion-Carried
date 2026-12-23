import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageError } from "./args.js";
import { defaultOrderName, firstDateText, parseDuration, parseUtcTime } from "./order-input.js";

test("a length of time is a whole number and one unit, in seconds", () => {
  assert.equal(parseDuration("90s", "--every"), 90n);
  assert.equal(parseDuration("45m", "--every"), 2_700n);
  assert.equal(parseDuration("12h", "--every"), 43_200n);
  assert.equal(parseDuration("30d", "--every"), 2_592_000n);
  assert.equal(parseDuration("2w", "--every"), 1_209_600n);
  for (const bad of ["30", "d", "1.5d", "-1d", "30 days", "", "1y"]) {
    assert.throws(() => parseDuration(bad, "--every"), UsageError, bad);
  }
  assert.throws(() => parseDuration("x", "--first-in"), /--first-in: "x" is not a length of time/);
});

test("a date is read as UTC, with an optional time, and a date that does not exist is refused", () => {
  assert.equal(parseUtcTime("1970-01-02", "--first"), 86_400n);
  assert.equal(parseUtcTime("2027-01-03T09:00", "--first"), 1_798_966_800n);
  assert.equal(parseUtcTime("2027-01-03 09:00:30", "--first"), 1_798_966_830n);
  for (const bad of [
    "2027-02-30",
    "2027-13-01",
    "2027-01-03T24:00",
    "03/01/2027",
    "2027-1-3",
    "soon",
  ]) {
    assert.throws(() => parseUtcTime(bad, "--first"), UsageError, bad);
  }
});

test("a default rule name is short, readable and within 20 bytes", () => {
  const name = defaultOrderName("GAEQ2XQBVS6PMFHGTPR3FMVZQ6X4D3GWXZZYQJ3D5U5MYUOUZVMRH7SK");
  assert.equal(name, "order-GAEQH7SK");
  assert.ok(new TextEncoder().encode(name).length <= 20);
});

test("the --first text printed for a time counted from now types back to the same second", () => {
  for (const t of [1_797_982_447n, 1_800_000_000n, 1_798_000_001n]) {
    assert.equal(parseUtcTime(firstDateText(t), "--first"), t);
  }
  assert.equal(firstDateText(1_800_000_000n), "2027-01-15T08:00:00");
});
