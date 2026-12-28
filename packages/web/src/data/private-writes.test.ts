import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolError } from "@motion-carried/core";
import { type ApproveView, postApprovals } from "./approve.js";
import { type PreparedAction, sendAction } from "./lifecycle.js";
import { saveReadToken } from "./read-token.js";
import { ACCOUNT, ID, TOKEN, testApp } from "./test-support.js";

const TOKEN_ID = "1".repeat(16);

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
}

/**
 * A pool that treats a private treasury the way the real one does: it accepts the token for the
 * treasury's token list, and answers every proposal route with "No proposal has this id." to a
 * request that does not carry it. What the real handler does is tested in the pool package; this
 * is the web's side of it, where the client is the real PoolClient made by the page's own app.
 */
function privatePool(): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = String(input).replace("https://pool.test", "");
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
    seen.push({ method: init?.method ?? "GET", path, authorization });
    const json = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (path.startsWith(`/v1/treasuries/${ACCOUNT}/read-tokens`)) {
      return json(200, {
        items: [{ id: TOKEN_ID, kind: "bearer", issuer: "GISSUER", issuedAt: 10, expiresAt: 5000 }],
      });
    }
    if (authorization?.includes(TOKEN)) {
      // The proposal is found: what the page does with a canned answer is not this test's concern.
      return json(500, { error: { code: "internal", message: "the request reached the pool" } });
    }
    return json(404, { error: { code: "not_found", message: "No proposal has this id." } });
  };
  return { fetch: fetcher as typeof fetch, seen };
}

const proof = { publicKey: ACCOUNT, signature: "ab".repeat(64) };
const proposal = { id: ID, treasury: ACCOUNT, kind: "classic", chunks: [] } as never;

async function attempts(app: ReturnType<typeof testApp>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const view = { proposal } as unknown as ApproveView;
  const sessions = { sessions: [{}], notes: [] } as never;
  const action = (kind: "cancel" | "withdraw"): PreparedAction =>
    ({
      kind,
      proposal,
      actor: { address: ACCOUNT, approval: ACCOUNT, label: "a signer" },
      at: 1000,
      message: "m",
    }) as never;
  const run = async (name: string, f: () => Promise<unknown>): Promise<void> => {
    try {
      await f();
      out[name] = "answered";
    } catch (e) {
      out[name] = (e as Partial<PoolError>).code ?? String(e);
    }
  };
  await run("approvals", () => postApprovals(app, view, sessions));
  await run("cancel", () => sendAction(app, action("cancel"), proof as never));
  await run("withdraw", () => sendAction(app, action("withdraw"), proof as never));
  await run("executions", () => app.client().recordExecution(ID, 0, "cd".repeat(32)));
  return out;
}

test("the page's approve, cancel, withdraw and execution record carry the read token it holds, and without it a private treasury's proposal is not found", async () => {
  const bare = privatePool();
  const without = await attempts(testApp(bare as never));
  assert.deepEqual(without, {
    approvals: "not_found",
    cancel: "not_found",
    withdraw: "not_found",
    executions: "not_found",
  });
  assert.ok(bare.seen.every((s) => s.authorization === undefined));

  const pool = privatePool();
  const app = testApp(pool as never);
  const saved = await saveReadToken(app, { treasury: ACCOUNT, token: TOKEN, tabOnly: false });
  assert.equal(saved.saved, true, saved.message);
  pool.seen.length = 0;
  const held = await attempts(app);
  // Each write reached the pool carrying the token (the pool then found the proposal and the
  // canned answer is not one the page can use, which is the only thing that goes wrong here).
  for (const [name, result] of Object.entries(held)) {
    assert.notEqual(result, "not_found", `${name} was refused as if the proposal did not exist`);
  }
  const writes = pool.seen.filter((s) => s.method === "POST");
  assert.deepEqual(
    writes.map((s) => s.path.split("/").pop()),
    ["approvals", "cancel", "withdraw", "executions"],
  );
  for (const w of writes) assert.equal(w.authorization, `Bearer ${TOKEN}`, w.path);
});
