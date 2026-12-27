import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FOLD_LEDGERS,
  FOLD_PREFIX,
  foldToFit,
  type Movement,
  movementToJson,
} from "@motion-carried/core";
import { compareMovements, hostOf, sameNode } from "./second-rpc-compare.js";

const SENDER = "GBTFTNTYWDDBY2O64EESAAKVUJTI7USTOU6JV6TBSXK5IUTSV35ONQYH";
const DAY = 400 * FOLD_LEDGERS;
const move = (n: number, delta: bigint, over: Partial<Movement> = {}): Movement => ({
  id: `${String(n).padStart(19, "0")}-0000000001`,
  source: "events",
  ledger: DAY + 100 + n,
  closedAt: 1_800_000_000,
  txHash: String(n).padStart(64, "a"),
  asset: "native",
  delta,
  kind: "transfer",
  counterparty: SENDER,
  ...over,
});
const range = {
  lo: DAY,
  hi: DAY + FOLD_LEDGERS - 1,
  booksFrom: DAY,
  booksThrough: DAY + FOLD_LEDGERS - 1,
};
const proved = (): boolean => true;
/** What the books store for one read: the movements as the sync folds them. */
const stored = (rows: Movement[]) =>
  foldToFit(rows, { room: 100, noiseRoom: 100 }).movements.map(movementToJson);
const there = (rows: Movement[]) => rows.map(movementToJson);

test("two dust transfers from one sender, kept by the books as one folded row, are not a difference", () => {
  const rows = [move(1, 5n), move(2, 7n)];
  const books = stored(rows);
  assert.equal(books.length, 1);
  assert.ok(books[0]?.id.startsWith(FOLD_PREFIX));
  const r = compareMovements(books, there(rows), range, proved);
  assert.deepEqual([r.onlyMine, r.onlyTheirs, r.differences, r.totals], [0, 0, [], []]);
  assert.equal(
    r.compared,
    2,
    "both transfers of the second RPC were compared, as a count and a total",
  );
});

test("a changed amount of one folded transfer on the second node is a difference, with both totals named", () => {
  const books = stored([move(1, 5n), move(2, 7n)]);
  const r = compareMovements(books, there([move(1, 5n), move(2, 8n)]), range, proved);
  assert.equal(r.totals.length, 1);
  assert.match(r.totals[0] ?? "", /2 totalling 12 base units here and 2 totalling 13 there/);
});

test("a folded transfer that the second node does not hold is a difference in the count and the total", () => {
  const books = stored([move(1, 5n), move(2, 7n)]);
  const r = compareMovements(books, there([move(1, 5n)]), range, proved);
  assert.match(r.totals[0] ?? "", /2 totalling 12 base units here and 1 totalling 5 there/);
});

test("movements the books keep one by one are still compared by id, amount and counterparty beside a folded group", () => {
  const out = move(9, -1_000n, { kind: "transfer", counterparty: "GOUT" });
  const rows = [move(1, 5n), move(2, 7n), out];
  const books = stored(rows);
  const same = compareMovements(books, there(rows), range, proved);
  assert.deepEqual([same.onlyMine, same.onlyTheirs, same.differences, same.totals], [0, 0, [], []]);
  const changed = compareMovements(
    books,
    there([move(1, 5n), move(2, 7n), { ...out, delta: -999n }]),
    range,
    proved,
  );
  assert.match(
    changed.differences[0] ?? "",
    /has a different amount: -1000 base units here, -999 there/,
  );
  const missing = compareMovements(books, there([move(1, 5n), move(2, 7n)]), range, proved);
  assert.equal(missing.onlyMine, 1);
});

test("without any folded row the comparison is the same as before: by id, so a missing transfer is only on one side", () => {
  const rows = [move(1, 50_000_000n), move(2, 60_000_000n, { counterparty: "GOTHER" })];
  const books = stored(rows);
  assert.ok(books.every((m) => !m.id.startsWith(FOLD_PREFIX)));
  const r = compareMovements(books, there([rows[0] as Movement]), range, proved);
  assert.equal(r.onlyMine, 1);
  assert.equal(r.onlyTheirs, 0);
});

test("the transfers of a token contract the books did not keep are left out on the second node's side too", () => {
  const spam = move(3, 1n, { asset: "contract:CSPAM" });
  const rows = [move(1, 5n), move(2, 7n)];
  const r = compareMovements(
    stored(rows),
    there([...rows, spam]),
    range,
    (asset) => asset !== "contract:CSPAM",
  );
  assert.deepEqual([r.onlyMine, r.onlyTheirs, r.totals], [0, 0, []]);
  const counted = compareMovements(stored(rows), there([...rows, spam]), range, proved);
  assert.equal(counted.onlyTheirs, 1, "a token the books do keep is compared like any other");
});

test("a day the range starts inside, or the second node has not finished, is named and not compared as a group", () => {
  const rows = [move(1, 5n), move(2, 7n)];
  const books = stored(rows);
  const startsInside = compareMovements(
    books,
    there([move(1, 5n)]),
    { ...range, lo: DAY + 50 },
    proved,
  );
  assert.deepEqual(startsInside.totals, []);
  assert.match(startsInside.skipped[0] ?? "", /the range starts inside that day/);
  const behind = compareMovements(
    books,
    there([move(1, 5n)]),
    { lo: DAY, hi: DAY + 200, booksFrom: DAY, booksThrough: DAY + 5_000 },
    proved,
  );
  assert.deepEqual(behind.totals, []);
  assert.match(behind.skipped[0] ?? "", /had not reached its end/);
});

test("a second RPC's address is said by its host alone, and two spellings of one address are one node", () => {
  assert.equal(hostOf("https://user:pass@node.example:8443/KEYKEY?token=1"), "node.example:8443");
  assert.equal(hostOf("not a url"), "an address that could not be read");
  assert.ok(sameNode("https://Node.Example/", "https://node.example"));
  assert.ok(sameNode("https://node.example:443/rpc/", "https://node.example/rpc"));
  assert.ok(!sameNode("https://node.example/a", "https://node.example/b"));
  assert.ok(!sameNode("https://node.example", "http://node.example"));
  assert.ok(!sameNode("https://one.example", "https://two.example"));
});
