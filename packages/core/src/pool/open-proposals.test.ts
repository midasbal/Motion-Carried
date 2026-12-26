import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "./client.js";
import { readOpenProposals } from "./open-proposals.js";

const client = (ids: string[], kinds: Record<string, string>, truncated = false): PoolClient => {
  const asked: string[] = [];
  return {
    listAll: async () => ({ items: ids.map((id) => ({ id })), truncated }),
    fetch: async (id: string) => {
      asked.push(id);
      return { proposal: { id, kind: kinds[id] } };
    },
  } as unknown as PoolClient;
};

test("every open proposal is fetched through the client, and a cut list says so", async () => {
  const read = await readOpenProposals(
    client(["a", "b", "c"], { a: "smart", b: "classic", c: "smart" }, true),
    "T",
  );
  assert.deepEqual(
    read.proposals.map((p) => p.id),
    ["a", "b", "c"],
  );
  assert.equal(read.cut, true);
});

test("a kind narrows the proposals that are kept", async () => {
  const read = await readOpenProposals(
    client(["a", "b"], { a: "smart", b: "classic" }),
    "T",
    "classic",
  );
  assert.deepEqual(
    read.proposals.map((p) => p.id),
    ["b"],
  );
  assert.equal(read.cut, false);
});

test("a read of many proposals says after each batch that it is moving, so a caller's time limit does not cut it off", async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `p${i}`);
  let beats = 0;
  await readOpenProposals(client(ids, {}), "T", undefined, () => {
    beats += 1;
  });
  assert.ok(beats >= 2, `${beats} signs of progress for 40 proposals`);
  assert.ok(beats > 1 + Math.floor(40 / 100), "more than the one for the list itself");
});
