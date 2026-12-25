import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { startLyingPool } from "./localpool.js";

const ID = "ab".repeat(32);

async function upstream(): Promise<{ url: string; close: () => void }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ proposal: { amount: "2" }, path: req.url }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => server.close(),
  };
}

test("a lying pool passes everything through, and changes the answer only while a lie is on", async () => {
  const real = await upstream();
  const liar = await startLyingPool(real.url, {
    amount: (answer) => {
      answer.proposal.amount = "999";
    },
  });
  try {
    const read = async (): Promise<string> =>
      (
        (await (await fetch(`${liar.url}/v1/proposals/${ID}`)).json()) as {
          proposal: { amount: string };
        }
      ).proposal.amount;
    assert.equal(await read(), "2");
    assert.equal(await liar.lying("amount", read), "999");
    assert.equal(await read(), "2", "the lie is off again afterwards");
    assert.equal(await liar.lying("unknown", read), "2", "a lie nobody defined changes nothing");
  } finally {
    liar.close();
    real.close();
  }
});

test("a lie is switched off even when the check inside it throws", async () => {
  const real = await upstream();
  const liar = await startLyingPool(real.url, {
    amount: (answer) => {
      answer.proposal.amount = "999";
    },
  });
  try {
    await assert.rejects(
      liar.lying("amount", async () => {
        throw new Error("the check failed");
      }),
      /the check failed/,
    );
    const body = (await (await fetch(`${liar.url}/v1/proposals/${ID}`)).json()) as {
      proposal: { amount: string };
    };
    assert.equal(body.proposal.amount, "2");
  } finally {
    liar.close();
    real.close();
  }
});

test("a failure inside the proxy is answered 502 instead of ending the process", async () => {
  const real = await upstream();
  const liar = await startLyingPool(real.url, {
    boom: () => {
      throw new Error("the forgery broke");
    },
  });
  try {
    const res = await liar.lying("boom", () => fetch(`${liar.url}/v1/proposals/${ID}`));
    assert.equal(res.status, 502);
    assert.match(
      ((await res.json()) as { error: { message: string } }).error.message,
      /forgery broke/,
    );
  } finally {
    liar.close();
    real.close();
  }
  const down = await startLyingPool("http://127.0.0.1:1", {});
  try {
    assert.equal((await fetch(`${down.url}/v1/health`)).status, 502);
  } finally {
    down.close();
  }
});

test("a lying pool that a browser page reads through answers the preflight and lets any origin read, and only when asked to", async () => {
  const real = await upstream();
  const open = await startLyingPool(real.url, {}, { cors: true });
  const closed = await startLyingPool(real.url, {});
  try {
    const preflight = await fetch(`${open.url}/v1/proposals/${ID}`, {
      method: "OPTIONS",
      headers: { "access-control-request-headers": "authorization,content-type" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.equal(
      preflight.headers.get("access-control-allow-headers"),
      "authorization,content-type",
    );
    const read = await fetch(`${open.url}/v1/proposals/${ID}`);
    assert.equal(read.headers.get("access-control-allow-origin"), "*");
    const plain = await fetch(`${closed.url}/v1/proposals/${ID}`);
    assert.equal(plain.headers.get("access-control-allow-origin"), null);
  } finally {
    open.close();
    closed.close();
    real.close();
  }
});
