import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import { knownFromBook, loadBook, saveBook, withoutPayee, withPayee } from "./payees.js";
import { lookalikeWindow } from "./payout.js";

test("the payee book keeps names in a private file on this machine and offers them as known payees", (t) => {
  const root = mkdtempSync(join(tmpdir(), "carried-book-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "payees");
  const treasury = Keypair.random().publicKey();
  const ana = Keypair.random().publicKey();
  let book = loadBook(dir, "testnet", treasury);
  assert.deepEqual(book.payees, {});
  book = withPayee(book, ana, "Ana, design", 100);
  saveBook(dir, book);
  const again = loadBook(dir, "testnet", treasury);
  assert.deepEqual(knownFromBook(again), [{ address: ana, source: "book", name: "Ana, design" }]);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, `testnet-${treasury}.json`)).mode & 0o777, 0o600);
  assert.equal(
    withPayee(again, ana, undefined, 200).payees[ana]?.added,
    100,
    "renaming keeps the date it was added",
  );
  assert.deepEqual(withoutPayee(again, ana).payees, {});
  assert.deepEqual(loadBook(dir, "mainnet", treasury).payees, {}, "each network has its own book");
});

test("the look-alike window is two whole numbers", () => {
  assert.deepEqual(lookalikeWindow("5,4"), { head: 5, tail: 4 });
  assert.equal(lookalikeWindow(undefined), undefined);
  for (const bad of ["5", "0,4", "a,b", "30,30"])
    assert.throws(() => lookalikeWindow(bad), UsageError);
});

test("a directory that already exists keeps its mode, and one made for the book is private", (t) => {
  const root = mkdtempSync(join(tmpdir(), "carried-book-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const treasury = Keypair.random().publicKey();
  const shared = join(root, "shared");
  mkdirSync(shared);
  chmodSync(shared, 0o755);
  saveBook(shared, loadBook(shared, "testnet", treasury));
  assert.equal(statSync(shared).mode & 0o777, 0o755, "a folder the person named is not closed");
  const fresh = join(root, "a", "b");
  saveBook(fresh, loadBook(fresh, "testnet", treasury));
  assert.equal(statSync(fresh).mode & 0o777, 0o700);
});
