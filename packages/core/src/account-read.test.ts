import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, test } from "node:test";
import { Horizon, rpc } from "@stellar/stellar-sdk";
import { AccountReadFailed, accountExists, accountSeenOnceCreated } from "./account-read.js";
import { retryingReads } from "./network.js";
import { serviceStatusSentence } from "./service-answer.js";
import { limitHorizon } from "./testnet.js";

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

/** A node on this machine that answers every request with one status and a plain text body. */
async function failing(status: number, body: string): Promise<string> {
  const server = createServer((_req, res) => {
    res.statusCode = status;
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const ADDRESS = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const notFound = (): Error =>
  Object.assign(new Error("Not Found"), { name: "NotFoundError", response: { status: 404 } });
const horizonDown = (): Error => new Error(serviceStatusSentence("The Horizon service", 500));
const rpcDown = (): Error => new Error(serviceStatusSentence("The Soroban RPC", 502));
const rpcMissing = (): Error => new Error(`Account not found: ${ADDRESS}`);

test("an account is missing only when a service really answered that it is: a Horizon that fails is answered by the RPC, and two that fail raise a sentence", async () => {
  const asked: string[] = [];
  const there = {
    horizon: {
      loadAccount: async () => {
        asked.push("horizon");
        throw horizonDown();
      },
    },
    rpc: {
      getAccount: async () => {
        asked.push("rpc");
        return {} as never;
      },
    },
  };
  assert.equal(await accountExists(there, ADDRESS), true, "Horizon failed, the RPC found it");
  assert.deepEqual(asked, ["horizon", "rpc"]);

  asked.length = 0;
  const absent = {
    horizon: {
      loadAccount: async () => {
        asked.push("horizon");
        throw notFound();
      },
    },
    rpc: {
      getAccount: async () => {
        asked.push("rpc");
        return {} as never;
      },
    },
  };
  assert.equal(await accountExists(absent, ADDRESS), false, "a real 404 is a real answer");
  assert.deepEqual(asked, ["horizon"], "a 404 is final: the RPC is not asked");

  const rpcAbsent = {
    horizon: { loadAccount: async () => Promise.reject(horizonDown()) },
    rpc: { getAccount: async () => Promise.reject(rpcMissing()) },
  };
  assert.equal(
    await accountExists(rpcAbsent, ADDRESS),
    false,
    "Horizon failed, the RPC found none",
  );

  const both = {
    horizon: { loadAccount: async () => Promise.reject(horizonDown()) },
    rpc: { getAccount: async () => Promise.reject(rpcDown()) },
  };
  await assert.rejects(accountExists(both, ADDRESS), (e: unknown) => {
    assert.ok(e instanceof AccountReadFailed);
    assert.match(e.message, /The Horizon service answered HTTP 500/);
    assert.match(e.message, /The Soroban RPC answered HTTP 502/);
    assert.match(e.message, /not taken as missing/);
    return true;
  });
  await assert.rejects(accountExists({}, ADDRESS), /No service is configured/);
});

test("an account that was just funded is waited for through a Horizon that fails and then recovers, and one that never shows is reported", async () => {
  let horizonAsks = 0;
  const flaky = {
    horizon: {
      loadAccount: async () => {
        horizonAsks++;
        if (horizonAsks < 3) throw horizonDown();
        if (horizonAsks < 5) throw notFound();
        return {} as never;
      },
    },
    // The RPC lags behind the ledger that made the account for its first two answers.
    rpc: {
      getAccount: async () => {
        throw rpcMissing();
      },
    },
  };
  const pauses: number[] = [];
  await accountSeenOnceCreated(flaky, ADDRESS, {
    pausesMs: [1, 1, 1, 1, 1],
    pause: async (ms) => void pauses.push(ms),
  });
  assert.equal(
    horizonAsks,
    5,
    "Horizon failed twice, said not found twice, then showed the account",
  );
  assert.equal(pauses.length, 4, "each answer that was not the account was waited out");

  // Neither service ever shows it: the wait ends with the sentence that says so, and nothing was taken as shown.
  const never = {
    horizon: { loadAccount: async () => Promise.reject(horizonDown()) },
    rpc: { getAccount: async () => Promise.reject(rpcMissing()) },
  };
  await assert.rejects(
    accountSeenOnceCreated(never, ADDRESS, { pausesMs: [1, 1], pause: async () => {} }),
    /does not show the account/,
  );
});

test("a Horizon and an RPC that answer with a server error say so in one sentence naming the service, never the service's own words", async () => {
  const url = await failing(500, "Internal Server Error");
  const horizon = limitHorizon(new Horizon.Server(url, { allowHttp: true }));
  await assert.rejects(horizon.loadAccount(ADDRESS), (e: unknown) => {
    const text = (e as Error).message;
    assert.equal(text, serviceStatusSentence("The Horizon service", 500));
    assert.match(text, /not a problem with your treasury/);
    assert.doesNotMatch(text, /Internal Server Error/);
    return true;
  });

  const node = await failing(403, "forbidden");
  const reader = retryingReads(new rpc.Server(node, { allowHttp: true }), 1);
  await assert.rejects(reader.getLatestLedger(), (e: unknown) => {
    assert.equal((e as Error).message, serviceStatusSentence("The Soroban RPC", 403));
    return true;
  });

  // An answer about the thing asked keeps its own words: a missing account is "not found", not a fault of the service.
  const missing = await failing(404, JSON.stringify({ status: 404, title: "Resource Missing" }));
  await assert.rejects(
    limitHorizon(new Horizon.Server(missing, { allowHttp: true })).loadAccount(ADDRESS),
    (e: unknown) => {
      assert.doesNotMatch((e as Error).message, /answered HTTP/);
      return true;
    },
  );
});
