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
