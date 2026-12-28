import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChainRecording, replayHorizon, replayRpc } from "@motion-carried/core";
import { loadFixture } from "@motion-carried/core/fixtures";
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { MemoryBooks } from "./memory.js";
import {
  type BooksEnv,
  bookStatement,
  effectsVsEventsText,
  publicMessage,
  syncBook,
} from "./sync.js";
import type { BookRegistration } from "./types.js";

const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
const idOf = (label: string): string => {
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === label);
  if (!hit) throw new Error(`no ${label}`);
  return hit[0];
};
const network = {
  name: "testnet",
  passphrase: "Test SDF Network ; September 2015",
  horizonUrl: "x",
} as BooksEnv["network"];
const clock = { t: 1000 };
const envOf = (over: Partial<BooksEnv> = {}): BooksEnv => ({
  network,
  horizon: replayHorizon(rec),
  now: () => clock.t,
  ...over,
});
const reg = (
  treasury: string,
  kind: "smart" | "classic",
  fromLedger = 0,
  atCreation = false,
): BookRegistration => ({
  network: "testnet",
  treasury,
  kind,
  fromLedger,
  atCreation,
  registeredAt: 1,
});

test("a classic treasury syncs from its creation, again changes nothing, and its statement is proved", async () => {
  const store = new MemoryBooks();
  const id = idOf("B");
  const { state } = await store.registerBook(reg(id, "classic"));
  const first = await syncBook(envOf(), store, state);
  assert.ok(first.movements > 0);
  assert.equal(first.startsAtCreation, true);
  assert.equal(first.lastError, undefined);
  const second = await syncBook(envOf(), store, first);
  assert.equal(second.movements, first.movements, "a second pass stores nothing twice");
  const out = await bookStatement(envOf(), store, "testnet", id);
  assert.ok(out);
  assert.equal(
    out.statement.proven,
    true,
    JSON.stringify(out.statement.assets.map((a) => a.proof.text)),
  );
});

test("a failed read keeps the position and shows the error; the next pass carries on", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const { state } = await store.registerBook(reg(id, "classic"));
  const broken = replayHorizon(rec);
  let calls = 0;
  const flaky = {
    url: broken.url,
    get: <T>(p: string): Promise<T> => {
      calls += 1;
      if (calls > 2) return Promise.reject(new Error("Horizon answered 503"));
      return broken.get<T>(p);
    },
  };
  const bad = await syncBook(envOf({ horizon: flaky }), store, state);
  assert.match(bad.lastError ?? "", /503/);
  assert.equal(bad.throughLedger, 0);
  const good = await syncBook(envOf(), store, bad);
  assert.equal(good.lastError, undefined);
  assert.ok(good.throughLedger > 0);
});

test("a smart treasury that starts before the RPC's window gets an exact gap and an unproven statement", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319920 });
  const { state } = await store.registerBook(reg(id, "smart", 6319900, true));
  const synced = await syncBook(envOf({ rpc }), store, state);
  assert.deepEqual(
    synced.gaps.map((g) => [g.from, g.to]),
    [[6319900, 6319919]],
  );
  // The same pass again does not add the gap twice.
  const again = await syncBook(envOf({ rpc }), store, synced);
  assert.equal(again.gaps.length, 1);
  assert.equal(again.throughLedger, 6320065);
});

test("a second RPC that returns the same movements is recorded as agreeing, and one that does not as differing", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const health = { latestLedger: 6320065, oldestLedger: 6319000 };
  const rpc = replayRpc(acct.events, health);
  const { state } = await store.registerBook(reg(id, "smart", 6319900, true));
  const agree = await syncBook(envOf({ rpc, rpc2: replayRpc(acct.events, health) }), store, state);
  const c1 = agree.crossChecks.find((c) => c.id === "second-rpc");
  assert.equal(c1?.ok, true, c1?.text);

  const store2 = new MemoryBooks();
  const { state: s2 } = await store2.registerBook(reg(id, "smart", 6319900, true));
  const missing = replayRpc(acct.events.slice(1), health);
  const differ = await syncBook(envOf({ rpc, rpc2: missing }), store2, s2);
  const c2 = differ.crossChecks.find((c) => c.id === "second-rpc");
  assert.equal(c2?.ok, false);
  assert.match(c2?.text ?? "", /differs/);
});

/** An RPC that replays the events and answers every balance read with one number at one ledger. */
function rpcWithBalance(
  events: Parameters<typeof replayRpc>[0],
  balance: bigint,
  ledger = 6320065,
): ReturnType<typeof replayRpc> {
  const base = replayRpc(events, { latestLedger: 6320065, oldestLedger: 6319000 });
  const answer = { results: [{ xdr: nativeToScVal(balance, { type: "i128" }).toXDR("base64") }] };
  return {
    url: base.url,
    call: <T>(method: string, params?: unknown): Promise<T> =>
      method === "simulateTransaction"
        ? Promise.resolve({ ...answer, latestLedger: ledger } as T)
        : base.call<T>(method, params),
  };
}

/** The same events with the amount of the first plain transfer changed by one base unit. */
function withChangedAmount(events: Parameters<typeof replayRpc>[0]): typeof events {
  let done = false;
  return events.map((e) => {
    const value = scValToNative(xdr.ScVal.fromXDR(e.value, "base64"));
    if (done || typeof value !== "bigint") return e;
    done = true;
    return { ...e, value: nativeToScVal(value + 1n, { type: "i128" }).toXDR("base64") };
  });
}

async function secondRpcVerdict(
  rpc2: ReturnType<typeof replayRpc>,
  balance = 500n,
  from = 6319900,
  firstEvents?: Parameters<typeof replayRpc>[0],
) {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const { state } = await store.registerBook(reg(id, "smart", from, true));
  const synced = await syncBook(
    envOf({ rpc: rpcWithBalance(firstEvents ?? acct.events, balance), rpc2 }),
    store,
    state,
  );
  const check = synced.crossChecks.find((c) => c.id === "second-rpc");
  assert.ok(check, "the second RPC was compared");
  return { check, events: acct.events };
}

test("a second RPC with the same movements, amounts and closing balance agrees, and the sentence says what was compared", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const { check } = await secondRpcVerdict(rpcWithBalance(acct.events, 500n));
  assert.equal(check.ok, true, check.text);
  assert.match(check.text, /exactly the same \d+ movements?, with the same amounts, for ledgers/);
  assert.match(check.text, /the same closing balance of \d+ assets? at ledger 6320065/);
});

test("a second RPC that returns the same movement ids with one amount different fails, naming the movement and both amounts", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const changed = withChangedAmount(acct.events);
  assert.deepEqual(
    changed.map((e) => e.id),
    acct.events.map((e) => e.id),
    "the ids are the same",
  );
  const { check } = await secondRpcVerdict(rpcWithBalance(changed, 500n));
  assert.equal(check.ok, false);
  assert.match(
    check.text,
    /movement \S+ has a different amount: -?\d+ base units here, -?\d+ there/,
  );
  assert.doesNotMatch(check.text, /only here/);
});

test("a second RPC that differs only in the closing balance fails, naming the asset, the ledger and both balances", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const { check } = await secondRpcVerdict(rpcWithBalance(acct.events, 501n));
  assert.equal(check.ok, false);
  assert.match(
    check.text,
    /the closing balance of native at ledger 6320065: 500 base units here, 501 there/,
  );
  assert.doesNotMatch(check.text, /different amount|only here/);
});

test("two RPCs that answer one ledger apart are compared when nothing moved between them, and a difference still fails", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const last = Math.max(...acct.events.map((e) => e.ledger));
  assert.ok(last < 6320064, "the recorded events end before the two ledgers");
  const agreed = await secondRpcVerdict(rpcWithBalance(acct.events, 500n, 6320064));
  assert.equal(agreed.check.ok, true, agreed.check.text);
  assert.match(
    agreed.check.text,
    /same closing balance of \d+ assets? at ledgers 6320065 here and 6320064 there, with nothing moving between them/,
  );
  const differed = await secondRpcVerdict(rpcWithBalance(acct.events, 501n, 6320064));
  assert.equal(differed.check.ok, false);
  assert.match(differed.check.text, /500 base units here, 501 there/);
});

test("closing balances read at different ledgers are not compared, and the sentence says so", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const { check } = await secondRpcVerdict(rpcWithBalance(acct.events, 999n, 6320070));
  assert.equal(check.ok, true, check.text);
  assert.match(check.text, /no closing balance was compared this time/);
});

test("a classic treasury's effects are compared with the RPC's contract events", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
  const { state } = await store.registerBook(reg(id, "classic"));
  const synced = await syncBook(envOf({ rpc }), store, state);
  const c = synced.crossChecks.find((x) => x.id === "effects-vs-events");
  assert.ok(c, "the cross-check ran");
  assert.equal(c.ok, true, c.text);
});

test("a treasury registered after it was created needs a stated checkpoint and says so", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
  const { state } = await store.registerBook(reg(id, "smart", 6319900, false));
  await syncBook(envOf({ rpc }), store, state);
  const out = await bookStatement(envOf({ rpc }), store, "testnet", id);
  assert.ok(out);
  assert.equal(out.statement.proven, false);
  assert.equal(
    out.statement.opening.kind,
    "unknown",
    "an opening nobody showed is not called creation",
  );
  assert.ok(out.statement.notes.some((n) => /checkpoint/.test(n)));
});

test("the words about a pool are said only when a pool was used, and a gap is said once", async () => {
  const run = async (source?: "pool" | "chain") => {
    const store = new MemoryBooks();
    const id = idOf("A");
    const acct = rec.accounts[id];
    assert.ok(acct);
    const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
    const { state } = await store.registerBook(reg(id, "smart", 6319900, false));
    await syncBook(envOf({ rpc }), store, state);
    const out = await bookStatement(envOf({ rpc }), store, "testnet", id, source ? { source } : {});
    assert.ok(out);
    return out.statement;
  };
  const pool = await run();
  const chain = await run("chain");
  assert.ok(pool.coverage.gaps.some((g) => /shown to the pool/.test(g.reason)));
  assert.ok(chain.coverage.gaps.length > 0);
  for (const g of chain.coverage.gaps) assert.doesNotMatch(g.reason, /pool/i);
  for (const n of chain.notes) assert.doesNotMatch(n, /\bpool\b/i, n);
  // The opening is announced in one note, never twice.
  assert.equal(chain.notes.filter((n) => /opening balance is not known/.test(n)).length, 1);
});

test("a failure a book shows to every reader holds no address, since an operator's node address can carry a key", () => {
  const text = publicMessage(
    new Error(
      "request to https://rpc.example.com/v1/SECRETKEY123/soroban failed, retry http://10.0.0.5:8000/x",
    ),
  );
  assert.doesNotMatch(text, /SECRETKEY123|rpc\.example|10\.0\.0\.5/);
  assert.match(text, /request to .* failed/);
  assert.ok(publicMessage("x".repeat(5000)).length <= 400);
});

test("a token the treasury has a rule for is read for its decimals, and one that cannot be read is listed as shown at seven places", async () => {
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const token = "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K";
  const base = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
  const answering = (answer: xdr.ScVal | undefined) => ({
    url: base.url,
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method !== "simulateTransaction") return base.call<T>(method, params);
      if (answer === undefined)
        return { error: "HostError: no such function", latestLedger: 6320065 } as T;
      return {
        results: [{ xdr: answer.toXDR("base64") }],
        latestLedger: 6320065,
      } as T;
    },
  });
  const statement = async (
    answer: xdr.ScVal | undefined,
    ruleTokens: ReadonlySet<string>,
  ): Promise<{ decimals: number | undefined; notes: readonly string[] }> => {
    const store = new MemoryBooks();
    const { state } = await store.registerBook(reg(id, "smart", 6319900, false));
    await syncBook(envOf({ rpc: answering(answer) }), store, state);
    const out = await bookStatement(envOf({ rpc: answering(answer) }), store, "testnet", id, {
      checkpoint: { ledger: 6319900, balances: { [`contract:${token}`]: "5" }, kind: "stated" },
      ruleTokens,
    });
    assert.ok(out);
    return {
      decimals: out.statement.assets.find((a) => a.asset === `contract:${token}`)?.meta.decimals,
      notes: out.statement.notes,
    };
  };
  const read = await statement(xdr.ScVal.scvU32(6), new Set([token]));
  assert.equal(read.decimals, 6, "the token's own scale, not seven");
  assert.equal(
    read.notes.some((n) => /Decimals not read/.test(n)),
    false,
  );
  const failed = await statement(undefined, new Set([token]));
  assert.equal(failed.decimals, 7);
  assert.ok(
    failed.notes.some((n) => n.startsWith("Decimals not read, shown as 7:") && n.includes(token)),
    failed.notes.join(" | "),
  );
  // A token with no rule is not asked, and is said not to have been read.
  const noRule = await statement(xdr.ScVal.scvU32(6), new Set());
  assert.equal(noRule.decimals, 7);
  assert.ok(noRule.notes.some((n) => n.startsWith("Decimals not read, shown as 7:")));
});

/** An RPC that refuses to look at more than `most` ledgers at once, as a busy public node does. */
function narrowRpc(
  inner: ReturnType<typeof replayRpc>,
  most: number,
  health = { latestLedger: 6320065, oldestLedger: 6319000 },
  asked: number[] = [],
): ReturnType<typeof replayRpc> {
  return {
    url: inner.url,
    call: <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "getHealth") return Promise.resolve({ status: "healthy", ...health } as T);
      if (method === "getEvents") {
        const p = params as { startLedger?: number; endLedger?: number };
        if (p.startLedger !== undefined) {
          const span = (p.endLedger ?? health.latestLedger + 1) - p.startLedger;
          asked.push(span);
          if (span > most) {
            return Promise.reject(
              new Error("RPC getEvents: [-32001] request exceeded processing limit threshold"),
            );
          }
        }
      }
      return inner.call<T>(method, params);
    },
  };
}

test("a second RPC that refuses wide spans is asked in spans it accepts, and every ledger is still compared", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const asked: number[] = [];
  const { check } = await secondRpcVerdict(
    narrowRpc(rpcWithBalance(acct.events, 500n), 300, undefined, asked),
    500n,
    6319100,
  );
  assert.equal(check.ok, true, check.text);
  assert.doesNotMatch(check.text, /could not be read/);
  assert.doesNotMatch(check.text, /Not compared/, "all the ledgers wanted were answered");
  assert.ok(
    asked.some((n) => n <= 300),
    "a span the node accepts was asked",
  );
  assert.ok(asked.length > 1, "the ledgers were asked in more than one span");
});

test("a second RPC that does not keep the older ledgers is compared where it does, and the sentence names the ledgers left out", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const health = { latestLedger: 6320065, oldestLedger: 6319990 };
  const { check } = await secondRpcVerdict(
    narrowRpc(rpcWithBalance(acct.events, 500n), 100_000, health),
  );
  assert.equal(check.ok, true, check.text);
  assert.match(check.text, /for ledgers 6319990 to \d+/);
  assert.match(
    check.text,
    /Not compared: ledgers 6319900 to 6319989 \(the second RPC keeps no older ledgers\)/,
  );
});

test("a second RPC that answers no span at all is still said to be unreadable, with the node's own words", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const { check } = await secondRpcVerdict(narrowRpc(rpcWithBalance(acct.events, 500n), 0));
  assert.equal(check.ok, false);
  assert.match(check.text, /The second RPC could not be read \(.*processing limit/);
});

/** The recorded events with two tiny incoming transfers from one sender added on one day. */
function withDust(events: Parameters<typeof replayRpc>[0], second = 7n): typeof events {
  const first = events[0];
  assert.ok(first);
  const dust = (n: number, amount: bigint): (typeof events)[number] => ({
    ...first,
    id: `${String(BigInt(first.id.slice(0, 19)) + BigInt(n)).padStart(19, "0")}-0000000000`,
    txHash: String(n).repeat(64).slice(0, 64),
    value: nativeToScVal(amount, { type: "i128" }).toXDR("base64"),
  });
  return [first, dust(21, 5n), dust(22, second), ...events.slice(1)];
}

test("two dust transfers from one sender, folded into one row by the books, are not a difference on the second RPC", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const events = withDust(acct.events);
  const { check } = await secondRpcVerdict(rpcWithBalance(events, 500n), 500n, 6319900, events);
  assert.equal(check.ok, true, check.text);
  assert.doesNotMatch(check.text, /only here|only there/);
});

test("a changed amount of one of those dust transfers on the second RPC still fails, with the totals of both sides", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const { check } = await secondRpcVerdict(
    rpcWithBalance(withDust(acct.events, 8n), 500n),
    500n,
    6319900,
    withDust(acct.events, 7n),
  );
  assert.equal(check.ok, false);
  assert.match(
    check.text,
    /3 totalling 100000000012 base units here and 3 totalling 100000000013 there/,
  );
});

test("a second RPC that holds nothing inside the range replaces an older agreement with a line that says nothing was compared", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const store = new MemoryBooks();
  const { state } = await store.registerBook(reg(idOf("A"), "smart", 6319900, true));
  const first = await syncBook(
    envOf({ rpc: rpcWithBalance(acct.events, 500n), rpc2: rpcWithBalance(acct.events, 500n) }),
    store,
    state,
  );
  assert.equal(first.crossChecks.find((c) => c.id === "second-rpc")?.ok, true);
  // The second node now keeps only ledgers after the last one the books cover.
  const late = { latestLedger: 6320090, oldestLedger: 6320090 };
  clock.t += 3600;
  const again = await syncBook(
    envOf({
      rpc: rpcWithBalance(acct.events, 500n),
      rpc2: replayRpc(acct.events, late),
    }),
    store,
    first,
  );
  const check = again.crossChecks.find((c) => c.id === "second-rpc");
  assert.equal(check?.ok, false);
  assert.match(check?.text ?? "", /was not compared this time/);
  assert.doesNotMatch(check?.text ?? "", /exactly the same/);
});

test("a second RPC's address is not printed in the note, only its host", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const base = rpcWithBalance(acct.events, 500n);
  const keyed = { ...base, url: "https://user:secret@node.example:8443/KEYKEY?token=abc" };
  const { check } = await secondRpcVerdict(keyed);
  assert.match(check.text, /A second RPC \(node\.example:8443\)/);
  assert.doesNotMatch(check.text, /KEYKEY|secret|token=abc/);
});

/** The ledgers of the recorded movements of the account used here. */
function movementLedgers(events: Parameters<typeof replayRpc>[0]): number[] {
  return events.map((e) => (e as unknown as { ledger: number }).ledger);
}

test("a second RPC whose history starts after the books' movements has nothing to compare, and the note says so and names every range left out, never as agreement", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const ledgers = movementLedgers(acct.events);
  const lastMovement = Math.max(...ledgers);
  // The books begin a long way before the last day this check reads; the second node keeps only the newest ledgers.
  const oldest = lastMovement + 50;
  const { check } = await secondRpcVerdict(
    narrowRpc(rpcWithBalance(acct.events, 500n), 100_000, {
      latestLedger: 6320065,
      oldestLedger: oldest,
    }),
    500n,
    6_300_000,
  );
  assert.doesNotMatch(check.text, /exactly the same/);
  assert.match(check.text, /no movement of this treasury fell inside them/);
  assert.match(check.text, /so no movement was compared/);
  assert.match(
    check.text,
    new RegExp(`for ledgers ${oldest} to 6320065|ledgers ${oldest} to 6320065`),
  );
  // The ledgers older than the last day this check reads, and the ones the second node does not keep.
  const start = 6320065 - 17_280;
  assert.match(
    check.text,
    new RegExp(
      `Not compared: ledgers 6300000 to ${start - 1} \\(this check reads only the last 17280 ledgers, about a day\\) and ledgers ${start} to ${oldest - 1} \\(the second RPC keeps no older ledgers\\)`,
    ),
  );
  assert.match(
    check.text,
    /\d+ movements? of the books (lies|lie) outside the compared ledgers and (was|were) not compared/,
  );
});

test("when the time allowed for the second RPC runs out, the note names the ledgers it did not reach and the reason, and the movements it did compare are still said", async () => {
  const acct = rec.accounts[idOf("A")];
  assert.ok(acct);
  const inner = narrowRpc(rpcWithBalance(acct.events, 500n), 100_000, {
    latestLedger: 6320065,
    oldestLedger: 6_300_000,
  });
  const realNow = Date.now;
  let skew = 0;
  const slow = {
    url: inner.url,
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      const out = await inner.call<T>(method, params);
      // The node answers its newest span and the clock then says the twenty seconds are gone.
      if (method === "getEvents") skew = 25_000;
      return out;
    },
  };
  Date.now = () => realNow() + skew;
  try {
    const { check } = await secondRpcVerdict(slow as never, 500n, 6_300_000);
    assert.match(check.text, /the time allowed for it \(20 seconds\) ran out/);
    assert.match(
      check.text,
      /Not compared: ledgers 6300000 to 6302784 \(this check reads only the last 17280 ledgers, about a day\)/,
    );
    assert.match(
      check.text,
      /ledgers 6302785 to \d+ \(the time allowed for it \(20 seconds\) ran out\)/,
    );
    assert.match(
      check.text,
      /exactly the same \d+ movements?/,
      "the part it reached is compared and said",
    );
  } finally {
    Date.now = realNow;
  }
});

test("Horizon's effects and the RPC's events: two empty sides are not an agreement, one equal side is, and a difference is named", () => {
  const empty = new Map<string, bigint>();
  const some = new Map([["abc native", 5n]]);
  const none = effectsVsEventsText(10, 20, empty, empty, []);
  assert.match(none, /were not compared on any transaction/);
  assert.doesNotMatch(none, /agree/);
  assert.match(
    effectsVsEventsText(10, 20, some, some, []),
    /agree on 1 transaction-asset pair in ledgers 10 to 20/,
  );
  assert.match(
    effectsVsEventsText(10, 20, some, empty, ["abc native"]),
    /disagree on 1 of 1 pairs in ledgers 10 to 20, for example abc native/,
  );
});
