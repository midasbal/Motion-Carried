import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { type rpc, SorobanDataBuilder, StrKey, type Transaction, xdr } from "@stellar/stellar-sdk";
import {
  ContractReadError,
  INCLUSION_FEE_CAP_STROOPS,
  INCLUSION_FEE_FLOOR_STROOPS,
  inclusionFee,
  readContract,
  refuseUnlessAccepted,
  simulate,
  TRANSACTION_WAIT_SECONDS,
  TransactionUnknown,
  waitForTransaction,
} from "./chain.js";
import { MAINNET, RpcDidNotAnswer, TESTNET } from "./network.js";
import { ArchivedEntryError } from "./rent/archived.js";

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));
const SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const tx = {} as unknown as Transaction;

const archivedData = (): string =>
  new SorobanDataBuilder()
    .setFootprint(
      [],
      [xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 7) }))],
    )
    .build()
    .toXDR("base64");

/** A node whose parsed answer is `parsed` and whose raw answer is `raw`; counts the calls of each. */
function node(parsed: unknown, raw: unknown = {}) {
  const calls = { parsed: 0, raw: 0, modes: [] as (string | undefined)[] };
  const server = {
    simulateTransaction: async (_t: unknown, _r: unknown, mode?: string) => {
      calls.parsed++;
      calls.modes.push(mode);
      return parsed;
    },
    _simulateTransaction: async (_t: unknown, _r: unknown, mode?: string) => {
      calls.raw++;
      calls.modes.push(mode);
      return raw;
    },
  } as unknown as rpc.Server;
  return { server, calls };
}

const what = { what: "Reading get_threshold", target: CONTRACT };

test("an error answer that carries a restore preamble raises the typed archived error, not the host's text", async () => {
  // The SDK parses an error answer into just { error, events }: the preamble is only in the raw answer.
  const { server, calls } = node(
    { error: "HostError: Error(Storage, ExceededLimit)", events: [] },
    {
      error: "HostError: Error(Storage, ExceededLimit)",
      restorePreamble: { minResourceFee: "6600000", transactionData: archivedData() },
    },
  );
  await assert.rejects(simulate(server, tx, what), (e: unknown) => {
    assert.ok(e instanceof ArchivedEntryError);
    assert.equal(e.restoreFee, "6600000");
    assert.equal(e.entries[0]?.kind, "contract-code");
    assert.equal(e.restoreCommand, `carried restore ${CONTRACT} --key NAME`);
    return true;
  });
  assert.equal(calls.raw, 1);
});

test("an archived entry is named before any error, whichever way the answer arrives", async () => {
  const preamble = { minResourceFee: "5", transactionData: new SorobanDataBuilder() };
  preamble.transactionData.setFootprint(
    [],
    [xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 8) }))],
  );
  const ok = node({ minResourceFee: "1", restorePreamble: preamble, events: [] });
  await assert.rejects(simulate(ok.server, tx, what), ArchivedEntryError);
  assert.equal(ok.calls.raw, 0, "a success answer already has its preamble");
});

test("an error without a preamble is returned for the caller to word, and a success is returned as it is", async () => {
  const failed = node({ error: "HostError: Error(Contract, #3000)", events: [] }, { error: "x" });
  const answer = await simulate(failed.server, tx, what);
  assert.ok("error" in answer);
  // An empty preamble is the node's way of saying there is none.
  const empty = node(
    { error: "HostError: x", events: [] },
    { error: "x", restorePreamble: { minResourceFee: "0", transactionData: "" } },
  );
  assert.ok("error" in (await simulate(empty.server, tx, what)));
  const fine = node({ minResourceFee: "1", events: [], result: { retval: xdr.ScVal.scvU32(1) } });
  assert.ok(!("error" in (await simulate(fine.server, tx, what))));
  assert.equal(fine.calls.raw, 0);
});

test("the authorization mode reaches the node on both asks", async () => {
  const { server, calls } = node({ error: "x", events: [] }, { error: "x" });
  await simulate(server, tx, { ...what, authMode: "enforce" });
  assert.deepEqual(calls.modes, ["enforce", "enforce"]);
});

test("a view call reads from an address that does not exist, so testnet and mainnet use the same one", async () => {
  const server = {
    getAccount: async () => {
      throw new Error("a view call must not load its source account");
    },
    simulateTransaction: async (t: Transaction) => {
      assert.equal(t.source, SOURCE);
      assert.equal(t.sequence, "1");
      return { minResourceFee: "1", events: [], result: { retval: xdr.ScVal.scvU32(7) } };
    },
  } as unknown as rpc.Server;
  for (const network of [TESTNET, MAINNET]) {
    const v = await readContract(server, network, SOURCE, CONTRACT, "get_threshold", []);
    assert.equal(v.type === "scvU32" ? v.u32 : undefined, 7);
  }
});

test("a call the host cannot find is a typed read error that says so", async () => {
  const server = {
    simulateTransaction: async () => ({
      error: "HostError: Error(WasmVm, MissingValue)",
      events: [],
    }),
    _simulateTransaction: async () => ({ error: "x" }),
  } as unknown as rpc.Server;
  await assert.rejects(
    readContract(server, TESTNET, SOURCE, CONTRACT, "get_context_rules_count", []),
    (e: unknown) => {
      assert.ok(e instanceof ContractReadError);
      assert.equal(e.missingFunction, true);
      assert.equal(e.fn, "get_context_rules_count");
      assert.match(e.message, /^get_context_rules_count could not be read: /);
      return true;
    },
  );
  const refused = {
    simulateTransaction: async () => ({ error: "HostError: Error(Contract, #3000)", events: [] }),
    _simulateTransaction: async () => ({ error: "x" }),
  } as unknown as rpc.Server;
  await assert.rejects(
    readContract(refused, TESTNET, SOURCE, CONTRACT, "get_context_rule", []),
    (e: unknown) => e instanceof ContractReadError && e.missingFunction === false,
  );
});

// ------------------------------------------------------------------ the inclusion fee

const stats = (p90: string) =>
  ({
    getFeeStats: async () => ({ sorobanInclusionFee: { p90 } }),
  }) as unknown as rpc.Server;

test("the inclusion bid follows the 90th percentile of recent fees, between a floor and a cap", async () => {
  assert.equal(await inclusionFee(stats("625000")), 625_000n, "congested: the going rate");
  assert.equal(await inclusionFee(stats("100")), INCLUSION_FEE_FLOOR_STROOPS, "quiet: the floor");
  assert.equal(await inclusionFee(stats("900000000")), INCLUSION_FEE_CAP_STROOPS, "freak: the cap");
});

test("when the fee statistics cannot be read the bid is the floor", async () => {
  const down = {
    getFeeStats: async () => {
      throw new Error("Request failed with status code 503");
    },
  } as unknown as rpc.Server;
  assert.equal(await inclusionFee(down), INCLUSION_FEE_FLOOR_STROOPS);
  assert.equal(await inclusionFee(stats("not a number")), INCLUSION_FEE_FLOOR_STROOPS);
  assert.equal(await inclusionFee({} as unknown as rpc.Server), INCLUSION_FEE_FLOOR_STROOPS);
});

// ------------------------------------------------------------------ waiting for a result

/** Run `promise` to its end while the fake clock ticks one polling interval at a time. */
async function drive<T>(promise: Promise<T>, intervalMs: number, rounds: number): Promise<T> {
  let done = false;
  const settled = promise.finally(() => {
    done = true;
  });
  settled.catch(() => undefined);
  for (let i = 0; i < rounds && !done; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    mock.timers.tick(intervalMs);
  }
  return settled;
}

test("a result is waited for as long as the transaction can still land, then reported as unknown with its hash", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    let checks = 0;
    const server = {
      getTransaction: async () => {
        checks++;
        return { status: "NOT_FOUND" };
      },
    } as unknown as rpc.Server;
    await assert.rejects(drive(waitForTransaction(server, "abc123"), 1500, 200), (e: unknown) => {
      assert.ok(e instanceof TransactionUnknown);
      assert.equal(e.hash, "abc123");
      assert.equal(e.seconds, TRANSACTION_WAIT_SECONDS);
      assert.match(e.message, /abc123/);
      assert.match(e.message, /look the hash up/);
      return true;
    });
    assert.equal(checks, 80, "80 checks 1.5 seconds apart are 120 seconds");
  } finally {
    mock.timers.reset();
  }
});

test("a node that keeps answering 503 slowly ends the wait by the clock, with the seconds actually waited", async () => {
  let asked = 0;
  const slow = {
    getTransaction: async () => {
      asked++;
      await new Promise((r) => setTimeout(r, 40));
      throw Object.assign(new Error("Request failed with status code 503"), {
        response: { status: 503 },
      });
    },
  } as unknown as rpc.Server;
  const began = Date.now();
  // Fifty asks two milliseconds apart are a window of 100 milliseconds: the asks are 40 apart.
  await assert.rejects(waitForTransaction(slow, "slow", 50, 2), (e: unknown) => {
    assert.ok(e instanceof TransactionUnknown);
    assert.equal(e.attempts, asked);
    return true;
  });
  assert.ok(asked < 10, `the wait ended after ${asked} asks, not after all fifty`);
  assert.ok(Date.now() - began < 1000);
});

test("the seconds a wait reports are the clock's, not the number of asks times the pause between them", async () => {
  // One ask takes 700 ms and the pause is 200 ms: the wait lasted about 0.9 s, which the asks and
  // the pause alone would put at 0.2 s. The window of 600 ms is over after the first ask.
  let asked = 0;
  const slow = {
    getTransaction: async () => {
      asked++;
      await new Promise((r) => setTimeout(r, 700));
      throw Object.assign(new Error("Request failed with status code 503"), {
        response: { status: 503 },
      });
    },
  } as unknown as rpc.Server;
  await assert.rejects(waitForTransaction(slow, "slow", 3, 200), (e: unknown) => {
    assert.ok(e instanceof TransactionUnknown);
    assert.equal(asked, 1);
    assert.equal(e.seconds, 1, "about 0.9 s were really waited");
    return true;
  });
});

test("a lookup that fails for a moment counts as no result yet, and a real error stops the wait", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let n = 0;
    const server = {
      getTransaction: async () => {
        n++;
        if (n === 1)
          throw Object.assign(new Error("Request failed with status code 503"), {
            response: { status: 503 },
          });
        if (n === 2) return { status: "NOT_FOUND" };
        return { status: "SUCCESS", ledger: 12, returnValue: undefined };
      },
    } as unknown as rpc.Server;
    const out = await drive(waitForTransaction(server, "h"), 1500, 10);
    assert.equal(out.status, "SUCCESS");
    assert.equal(out.ledger, 12);
    assert.equal(n, 3);
    const broken = {
      getTransaction: async () => {
        throw new Error("Request failed with status code 400");
      },
    } as unknown as rpc.Server;
    await assert.rejects(drive(waitForTransaction(broken, "h"), 1500, 10), /status code 400/);

    // A lookup the node never answers is "no result yet" for a few asks, then the wait ends as unknown.
    let asked = 0;
    const lagging = {
      getTransaction: async () => {
        asked++;
        if (asked <= 2) throw new RpcDidNotAnswer("getTransaction", 30);
        return { status: "SUCCESS", ledger: 5, returnValue: undefined };
      },
    } as unknown as rpc.Server;
    assert.equal((await drive(waitForTransaction(lagging, "h"), 1500, 10)).status, "SUCCESS");
    let silent = 0;
    const mute = {
      getTransaction: async () => {
        silent++;
        throw new RpcDidNotAnswer("getTransaction", 30);
      },
    } as unknown as rpc.Server;
    await assert.rejects(
      drive(waitForTransaction(mute, "h"), 1500, 10),
      (e: unknown) => e instanceof TransactionUnknown && /may still land/.test(e.message),
    );
    assert.equal(silent, 4);
  } finally {
    mock.timers.reset();
  }
});

// ------------------------------------------------------------------ a refused submission

const resultWith = (code: number): xdr.TransactionResult => {
  const result = Buffer.alloc(4);
  result.writeInt32BE(code);
  return xdr.TransactionResult.fromXDR(
    Buffer.concat([Buffer.from("0000000000000064", "hex"), result, Buffer.alloc(4)]),
  );
};

test("a refused submission is named by its result code, not left as a block of XDR", () => {
  // -7 is txINSUFFICIENT_BALANCE, -5 is txBAD_SEQ
  assert.throws(
    () => refuseUnlessAccepted({ status: "ERROR", errorResult: resultWith(-7) }),
    /Submission refused: the paying account's balance cannot cover the whole fee the transaction bids, which is more than its price \(txInsufficientBalance\)/,
  );
  assert.throws(
    () => refuseUnlessAccepted({ status: "ERROR", errorResult: resultWith(-5) }),
    /sequence number was not the next one \(txBadSeq\)/,
  );
  assert.throws(
    () => refuseUnlessAccepted({ status: "ERROR", errorResult: resultWith(-12) }),
    /result code txNotSupported/,
  );
  assert.doesNotThrow(() => refuseUnlessAccepted({ status: "PENDING" }));
  assert.throws(() => refuseUnlessAccepted({ status: "TRY_AGAIN_LATER" }), /network is busy/);
});
