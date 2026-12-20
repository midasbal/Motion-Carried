import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { MAX_LISTED, PoolClient } from "./client.js";

const treasury = Keypair.random().publicKey();
const idOf = (n: number): string => n.toString(16).padStart(64, "0");

/** A pool whose list answers pages of `size` proposals, as many as `total`. */
function poolWith(total: number, size: number): { client: PoolClient; asked: string[] } {
  const asked: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input));
    asked.push(url.search);
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const to = Math.min(total, from + size);
    const body = {
      items: Array.from({ length: to - from }, (_, i) => ({ id: idOf(from + i), treasury })),
      ...(to < total ? { next: String(to) } : {}),
    };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { client: new PoolClient({ baseUrl: "http://pool.test", fetch, chain: false }), asked };
}

test("every proposal of a treasury is listed, page after page, not only the first 50", async () => {
  const { client, asked } = poolWith(120, 50);
  const all = await client.listAll(treasury, { status: "open" });
  assert.equal(all.items.length, 120);
  assert.equal(all.truncated, false);
  assert.equal(asked.length, 3);
  assert.ok(asked.every((q) => q.includes("status=open")));
});

test("a treasury with more proposals than the bound is cut and said to be", async () => {
  const { client } = poolWith(MAX_LISTED + 500, 500);
  const all = await client.listAll(treasury);
  assert.equal(all.truncated, true);
  assert.ok(all.items.length >= MAX_LISTED);
});
