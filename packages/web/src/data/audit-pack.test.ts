import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAuditPack, describeAuditPack } from "@motion-carried/core";
import { chain, honest } from "@motion-carried/core/fixtures";
import type { loadBooks } from "@motion-carried/indexer";
import { fakePool, testApp } from "./test-support.js";
import { makePack } from "./treasury.js";

type Loaded = Awaited<ReturnType<typeof loadBooks>>;

async function loadedOf(
  late: readonly string[] = [],
): Promise<{ loaded: Loaded; account: string }> {
  const w = chain();
  const { st, provenance } = await honest(w);
  const loaded = {
    statement: st,
    provenance,
    links: new Map(),
    lookAlikeNotes: Promise.resolve(late),
  } as unknown as Loaded;
  return { loaded, account: w.account };
}

test("the pack the page makes is the pack the command line makes, with the command line's sentence about it", async () => {
  const { loaded, account } = await loadedOf();
  const app = testApp(fakePool({}));
  const made = await makePack(app, account, loaded);
  const expected = buildAuditPack({
    statement: loaded.statement,
    provenance: loaded.provenance,
    proposals: [],
    createdAt: app.now(),
  });
  assert.equal(made.file, `${JSON.stringify(expected, null, 2)}\n`);
  assert.equal(made.digest, expected.digest);
  assert.equal(made.name, `audit-${account.slice(0, 8)}.json`);
  assert.equal(
    made.summary,
    describeAuditPack({
      assets: loaded.statement.assets.length,
      proposals: 0,
      transactions: loaded.provenance.length,
      proven: loaded.statement.proven,
    }),
  );
});

test("sentences that arrived after the statement belong to the pack's statement", async () => {
  const { loaded, account } = await loadedOf();
  const withNote = {
    ...loaded,
    lookAlikeNotes: Promise.resolve(["An address looks like another."]),
  };
  const made = await makePack(testApp(fakePool({})), account, withNote as Loaded);
  assert.match(made.file, /An address looks like another\./);
  const plainPack = await makePack(testApp(fakePool({})), account, loaded);
  assert.doesNotMatch(plainPack.file, /An address looks like another\./);
  assert.notEqual(made.digest, plainPack.digest);
});

test("a pool that cannot give the proposals behind the payments means no pack, said in one sentence", async () => {
  const { loaded, account } = await loadedOf();
  const linked = {
    ...loaded,
    links: new Map([["tx", { id: "ab".repeat(32) }]]),
  } as unknown as Loaded;
  await assert.rejects(
    makePack(testApp(fakePool({})), account, linked),
    /^Error: The proposals behind the payments could not be fetched from the pool \(.+\)\. A pack without them would claim less than it should, so none was made\.$/,
  );
});
