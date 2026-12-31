import assert from "node:assert/strict";
import { test } from "node:test";
import {
  balanceAt,
  balancePoints,
  decimalsFor,
  levels,
  STEP_COUNT,
  stepAt,
  tickText,
  VIEWS,
  type View,
  viewAt,
  weights,
} from "./how-chart.js";

test("the view at the start and the end of the scroll is the first and the last resting view", () => {
  assert.deepEqual(viewAt(0), VIEWS[0]);
  assert.deepEqual(viewAt(1), VIEWS[STEP_COUNT - 1]);
});

test("the view only depends on the position, and each step holds still after it has moved", () => {
  for (let i = 1; i < STEP_COUNT; i++) {
    const a = viewAt((i + 0.6) / STEP_COUNT);
    const b = viewAt((i + 0.9) / STEP_COUNT);
    assert.deepEqual(a, b);
    const rest = VIEWS[i] as View;
    for (const key of ["x0", "x1", "y0", "y1", "cursor"] as const) {
      assert.ok(Math.abs(a[key] - rest[key]) < 1e-6 * Math.max(1, Math.abs(rest[key])));
    }
  }
  assert.deepEqual(viewAt(0.31), viewAt(0.31));
});

test("a move never leaves the range between the two views it joins", () => {
  for (let i = 1; i < STEP_COUNT; i++) {
    for (let k = 0; k <= 10; k++) {
      const p = (i + (k / 10) * 0.42) / STEP_COUNT;
      const v = viewAt(p);
      const from = VIEWS[i - 1] as View;
      const to = VIEWS[i] as View;
      assert.ok(v.x1 - v.x0 >= Math.min(from.x1 - from.x0, to.x1 - to.x0) - 1e-6);
      assert.ok(v.x1 - v.x0 <= Math.max(from.x1 - from.x0, to.x1 - to.x0) + 1e-6);
      assert.ok(v.cursor >= Math.min(from.cursor, to.cursor) - 1e-6);
      assert.ok(v.cursor <= Math.max(from.cursor, to.cursor) + 1e-6);
    }
  }
});

test("exactly one step's text is in view at the rests, and none is lost between them", () => {
  for (let i = 0; i < STEP_COUNT; i++) {
    const w = weights((i + 0.6) / STEP_COUNT);
    assert.equal(w[i], 1);
    assert.equal(
      w.reduce((a, b) => a + b, 0),
      1,
    );
  }
  // The text swaps over each boundary: it is empty only for an instant, never for a stretch.
  let empty = 0;
  for (let k = 0; k <= 200; k++) {
    if (weights(k / 200).reduce((a, b) => a + b, 0) < 0.01) empty++;
  }
  assert.ok(empty <= STEP_COUNT, `${empty} of 201 positions show no text`);
  assert.equal(stepAt(1).index, STEP_COUNT - 1);
});

test("the balance line starts at nothing and ends at the chain's balance", () => {
  const pts = balancePoints();
  assert.deepEqual(pts[0], [6459625, 0]);
  assert.equal(pts[pts.length - 1]?.[1], 9996.7654322);
  assert.equal(balanceAt(6459634), 0);
  assert.equal(balanceAt(6459635), 10000);
  assert.equal(balanceAt(6459654), 9998.7654322);
});

test("axis levels fade with their spacing, and the marks are round numbers", () => {
  const lv = levels(6459648, 6459660, 400);
  assert.ok(lv.length >= 1);
  for (const l of lv) {
    assert.ok(l.line > 0 && l.line <= 1);
    assert.ok(l.label >= 0 && l.label <= 1);
    for (const v of l.values) assert.equal(Math.round(v / l.step) * l.step, v);
  }
  // Some level carries numbers at every zoom the chart uses.
  for (const v of VIEWS) {
    assert.ok(
      levels(v.x0, v.x1, 520).some((l) => l.label > 0.9),
      `no x numbers at ${v.x0}`,
    );
    assert.ok(
      levels(v.y0, v.y1, 360).some((l) => l.label > 0.9),
      `no y numbers at ${v.y0}`,
    );
  }
  assert.deepEqual(levels(5, 5, 400), []);
  assert.equal(decimalsFor(levels(9997.6, 10000.7, 360)), 0);
  assert.equal(decimalsFor(levels(9999.2, 10000.1, 360)), 1);
  assert.equal(tickText(9999.99, 2), "9,999.99");
  assert.equal(tickText(6459654, 0), "6,459,654");
  assert.equal(tickText(-900, 0), "-900");
});
