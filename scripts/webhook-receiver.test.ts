import assert from "node:assert/strict";
import { test } from "node:test";
import { signWebhookBody } from "@motion-carried/core";
import { type Receiver, receive } from "./webhook-receiver.js";

const SECRET = "ab".repeat(32);
const body = JSON.stringify({
  event: {
    id: "e1",
    type: "proposal.approved",
    network: "testnet",
    treasury: "CT<!channel>",
    short: "1a2b3c4d",
    approvals: { have: 1, need: 2 },
  },
});
const headers = (text: string, at = 1000) => ({
  "x-mc-timestamp": String(at),
  "x-mc-signature": signWebhookBody(SECRET, at, text),
});

test("a delivery is verified, posted to the chat once, and retried after a failure", async () => {
  const sent: string[] = [];
  let status = 500;
  const r: Receiver = {
    secret: SECRET,
    seen: new Set(),
    now: () => 1000,
    forward: {
      kind: "chat",
      url: "https://hooks.example.com/x",
      send: (async (_url: unknown, init: { body: string }) => {
        sent.push(init.body);
        return new Response(null, { status });
      }) as unknown as typeof fetch,
    },
  };
  assert.equal((await receive(r, headers(body), body)).status, 502);
  status = 200;
  assert.equal((await receive(r, headers(body), body)).status, 200);
  assert.equal((await receive(r, headers(body), body)).text, "Already handled.");
  assert.equal(sent.length, 2);
  assert.match(sent[1] as string, /approvals 1 of 2/);
  assert.ok(!(sent[1] as string).includes("<"));
});

test("a changed body, an old timestamp and a missing signature are refused", async () => {
  const printed: string[] = [];
  const r: Receiver = {
    secret: SECRET,
    seen: new Set(),
    now: () => 1000,
    forward: { kind: "print", print: (line) => printed.push(line) },
  };
  assert.equal((await receive(r, headers(body), `${body} `)).status, 401);
  assert.equal((await receive(r, headers(body, 100), body)).status, 401);
  assert.equal((await receive(r, {}, body)).status, 401);
  assert.deepEqual(printed, []);
});
