import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { PoolClient } from "./client.js";
import { READ_TOKENS_PER_REQUEST } from "./wire.js";

const treasury = StrKey.encodeContract(Buffer.alloc(32, 3));
const id = "ab".repeat(32);

/** A pool that answers every request with an empty list and keeps what it was sent. */
function rig(tokens: (treasury: string | undefined) => readonly string[]) {
  const sent: { method: string; path: string; authorization: string | undefined }[] = [];
  const asked: (string | undefined)[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    sent.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      authorization: headers.get("authorization") ?? undefined,
    });
    return new Response(JSON.stringify({ items: [], ok: true }), { status: 200 });
  };
  const client = new PoolClient({
    baseUrl: "http://pool.test",
    fetch,
    chain: false,
    readTokens: (t) => {
      asked.push(t);
      return tokens(t);
    },
  });
  return { client, sent, asked };
}

const swallow = (p: Promise<unknown>): Promise<unknown> => p.catch(() => undefined);

test("a read sends the tokens held for the treasury it names, in one Authorization value", async () => {
  const { client, sent, asked } = rig((t) => (t === treasury ? ["mcr_one", "mcr_two"] : []));
  await client.list(treasury, { status: "open" });
  await client.events(treasury);
  await swallow(client.listReadTokens(treasury));
  assert.deepEqual(
    sent.map((s) => s.authorization),
    ["Bearer mcr_one,mcr_two", "Bearer mcr_one,mcr_two", "Bearer mcr_one,mcr_two"],
  );
  assert.deepEqual(asked, [treasury, treasury, treasury]);
});

test("a read of a proposal by id or of a transaction asks for every token of the pool", async () => {
  const { client, sent, asked } = rig(() => ["mcr_one", "mcr_two"]);
  await swallow(client.fetch(id));
  await client.byTransaction("cd".repeat(32));
  assert.deepEqual(asked, [undefined, undefined]);
  assert.ok(sent.every((s) => s.authorization === "Bearer mcr_one,mcr_two"));
});

test("health never carries a token, a write carries none, and a book registration and a proposal post do", async () => {
  const { client, sent, asked } = rig(() => ["mcr_one"]);
  await client.health();
  await swallow(client.removeWebhook(treasury, "a".repeat(32), {} as never));
  await swallow(client.registerBook({ treasury } as never));
  await swallow(client.create({ id } as never, {} as never));
  assert.deepEqual(
    sent.map((s) => [s.method, s.path, s.authorization]),
    [
      ["GET", "/v1/health", undefined],
      ["DELETE", `/v1/treasuries/${treasury}/webhooks/${"a".repeat(32)}`, undefined],
      ["POST", "/v1/treasuries", "Bearer mcr_one"],
      ["POST", "/v1/proposals", "Bearer mcr_one"],
    ],
  );
  assert.deepEqual(asked, [undefined, undefined]);
});

test("every post about a proposal carries the tokens held, because the pool answers it only to a reader of the treasury", async () => {
  const { client, sent, asked } = rig(() => ["mcr_one"]);
  const proof = {} as never;
  await swallow(client.postApprovals(id, {} as never));
  await swallow(client.recordExecution(id, 0, "cd".repeat(32)));
  await swallow(client.cancel(id, proof, 1));
  await swallow(client.withdraw(id, "G", proof, 1));
  assert.deepEqual(
    sent.map((s) => [s.method, s.path, s.authorization]),
    ["approvals", "executions", "cancel", "withdraw"].map((route) => [
      "POST",
      `/v1/proposals/${id}/${route}`,
      "Bearer mcr_one",
    ]),
  );
  assert.deepEqual(asked, [undefined, undefined, undefined, undefined]);
});

test("no token means no header, and no more than eight are sent", async () => {
  const none = rig(() => []);
  await none.client.list(treasury);
  assert.equal(none.sent[0]?.authorization, undefined);
  const many = rig(() => Array.from({ length: 20 }, (_, i) => `mcr_${i}`));
  await many.client.list(treasury);
  assert.equal(many.sent[0]?.authorization?.split(",").length, READ_TOKENS_PER_REQUEST);
});

test("a registration is accepted with the same answer whether the book is new or kept, and any other answer is refused", async () => {
  const answers = [
    new Response(JSON.stringify({ treasury, kept: true }), { status: 200 }),
    new Response(JSON.stringify({ treasury, kept: true }), { status: 200 }),
  ];
  const client = new PoolClient({
    baseUrl: "http://pool.test",
    fetch: async () => answers.shift() as Response,
    chain: false,
  });
  await client.registerBook({ treasury });
  await client.registerBook({ treasury });
  const odd = new PoolClient({
    baseUrl: "http://pool.test",
    fetch: async () => new Response(JSON.stringify({ treasury, kind: "smart" }), { status: 201 }),
    chain: false,
  });
  await assert.rejects(odd.registerBook({ treasury }), /not in the expected format/);
});
