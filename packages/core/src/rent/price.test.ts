import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Keypair,
  type rpc,
  SorobanDataBuilder,
  type Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { TransactionUnknown } from "../chain.js";
import { mapLimit } from "../concurrency.js";
import { MAINNET, TESTNET } from "../network.js";
import { packByLimits, readTransactionLimits } from "./limits.js";
import {
  maxFeeOf,
  type PricedTx,
  packTransactions,
  priceTransaction,
  RENT_FEE_MARGIN_PERCENT,
  RentStopped,
  sendPlan,
  sendPriced,
} from "./price.js";
import { codeKey, restorableKeys } from "./ttl.js";

const k = (n: number): xdr.LedgerKey => codeKey(n.toString(16).padStart(2, "0").repeat(32));
const payer = Keypair.random();

/** The resources a transaction declares. */
const dataOf = (tx: Transaction): xdr.SorobanTransactionData =>
  (
    tx.toEnvelope() as unknown as {
      v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } };
    }
  ).v1.tx.ext.sorobanData;

/** A node that prices what it is asked and answers with the footprint `reply` picks. */
function pricing(reply: (asked: xdr.LedgerKey[]) => SorobanDataBuilder | Error | string) {
  const seen = { sims: 0 };
  const server = {
    simulateTransaction: async (tx: Transaction) => {
      seen.sims++;
      const data = dataOf(tx);
      const fp = data.resources.footprint;
      const asked = [...fp.readOnly, ...fp.readWrite];
      const r = reply(asked);
      if (r instanceof Error) throw r;
      if (typeof r === "string") return { error: r, events: [] };
      return { minResourceFee: "5000", transactionData: r, events: [] };
    },
  } as unknown as rpc.Server;
  return { server, seen };
}

test("an answer that names an entry the plan did not, or the other part of the footprint, is refused and never split", async () => {
  const asked = [k(1), k(2)];
  const extra = pricing(() => new SorobanDataBuilder().setFootprint([k(1), k(9)], []));
  await assert.rejects(
    packTransactions(extra.server, TESTNET, { kind: "extend", extendTo: 100 }, asked),
    /other entries than the plan names/,
  );
  assert.equal(
    extra.seen.sims,
    1,
    "an answer that does not match the plan is not tried again in halves",
  );

  const wrongPart = pricing(() => new SorobanDataBuilder().setFootprint([k(1)], [k(2)]));
  await assert.rejects(
    priceTransaction(wrongPart.server, TESTNET, { kind: "extend", extendTo: 100 }, asked),
    /other entries than the plan names/,
  );
  const restoreWrongPart = pricing(() => new SorobanDataBuilder().setFootprint([k(1)], []));
  await assert.rejects(
    priceTransaction(restoreWrongPart.server, TESTNET, { kind: "restore" }, asked),
    /other entries than the plan names/,
  );
});

test("an answer with fewer entries than asked is priced: the node leaves out an entry that needs nothing", async () => {
  const fewer = pricing(() => new SorobanDataBuilder().setFootprint([k(1)], []));
  const p = await priceTransaction(fewer.server, TESTNET, { kind: "extend", extendTo: 100 }, [
    k(1),
    k(2),
  ]);
  assert.equal(p.resourceFee, 5000n);
  assert.equal(p.keys.length, 2, "the plan still names what was asked");
  const none = pricing(() => new SorobanDataBuilder());
  assert.equal(
    (await priceTransaction(none.server, TESTNET, { kind: "extend", extendTo: 1 }, [k(1)])).total,
    5100n,
  );
});

test("a node that cannot be reached stops the pricing at once: only a refusal splits a batch", async () => {
  const down = pricing(() => new Error("Request failed with status code 503"));
  await assert.rejects(
    packTransactions(down.server, TESTNET, { kind: "extend", extendTo: 100 }, [k(1), k(2), k(3)]),
    /status code 503/,
  );
  assert.equal(down.seen.sims, 1);
  const refused = pricing((asked) =>
    asked.length > 1 ? "footprint too large" : new SorobanDataBuilder().setFootprint(asked, []),
  );
  const txs = await packTransactions(refused.server, TESTNET, { kind: "extend", extendTo: 5 }, [
    k(3),
    k(1),
    k(1),
    k(2),
  ]);
  assert.deepEqual(txs.map((t) => t.keys.length).sort(), [1, 1, 1], "duplicates are named once");
});

// ------------------------------------------------------------------ missing or unreadable

test("only the network's own missing-entry answer means an entry cannot be restored; a busy node is an error", async () => {
  const missing = {
    simulateTransaction: async () => ({ error: "Missing entry to restore for key abc" }),
  } as unknown as rpc.Server;
  assert.equal((await restorableKeys(missing, TESTNET, [k(1)])).size, 0);
  const busy = {
    simulateTransaction: async () => ({ error: "HostError: Error(Storage, ExceededLimit)\nmore" }),
  } as unknown as rpc.Server;
  await assert.rejects(
    restorableKeys(busy, TESTNET, [k(1), k(2)]),
    /^Error: The restore simulation failed: HostError: Error\(Storage, ExceededLimit\)$/,
  );
  // One entry missing among several: the others are still found one by one.
  const mixed = {
    simulateTransaction: async (tx: Transaction) => {
      const fp = dataOf(tx).resources.footprint;
      const keys = fp.readWrite;
      return keys.length > 1 || keys[0]?.toXDR("base64") === k(2).toXDR("base64")
        ? { error: "Missing entry to restore for key" }
        : { minResourceFee: "1", events: [] };
    },
  } as unknown as rpc.Server;
  const found = await restorableKeys(mixed, TESTNET, [k(1), k(2)]);
  assert.deepEqual([...found], [k(1).toXDR("base64")]);
});

// ------------------------------------------------------------------ sending

const priced = (n: number, resourceFee = 10_000n): PricedTx => ({
  operation: { kind: "extend", extendTo: 100 },
  keys: [k(n).toXDR("base64")],
  resourceFee,
  baseFee: 100n,
  total: resourceFee + 100n,
  data: new SorobanDataBuilder()
    .setFootprint([k(n)], [])
    .build()
    .toXDR("base64"),
});

/** A node that takes what it is sent and lands it; `outcomes` picks what each send gets. */
const hashOf = (tx: Transaction): string => Buffer.from(tx.hash()).toString("hex");
function sending(outcomes: ("ok" | "refused" | "failed" | "busy")[] = [], p90 = "300000") {
  const sent: Transaction[] = [];
  const failed = new Set<string>();
  const server = {
    getAccount: async () => new Account(payer.publicKey(), "5"),
    getFeeStats: async () => ({ sorobanInclusionFee: { p90 } }),
    sendTransaction: async (tx: Transaction) => {
      const how = outcomes[sent.length] ?? "ok";
      sent.push(tx);
      if (how === "busy") return { status: "TRY_AGAIN_LATER" };
      if (how === "refused") {
        return {
          status: "ERROR",
          errorResult: xdr.TransactionResult.fromXDR(
            Buffer.concat([
              Buffer.from("0000000000000064", "hex"),
              Buffer.from("fffffff9", "hex"),
              Buffer.alloc(4),
            ]),
          ),
        };
      }
      if (how === "failed") failed.add(hashOf(tx));
      return { status: "PENDING", hash: hashOf(tx) };
    },
    getTransaction: async (hash: string) => ({
      status: failed.has(hash) ? "FAILED" : "SUCCESS",
      ledger: 77,
      resultXdr: { feeCharged: 1234n },
    }),
  } as unknown as rpc.Server;
  return { server, sent };
}

test("a sent transaction bids the simulated resource fee with a margin plus the going inclusion fee, valid for the wait", async () => {
  const { server, sent } = sending();
  const out = await sendPriced(server, TESTNET, payer, priced(1, 10_000n));
  assert.equal(out.outcome.status, "SUCCESS");
  assert.equal(out.feeCharged, 1234n);
  const tx = sent[0] as Transaction;
  const resource = (10_000n * BigInt(100 + RENT_FEE_MARGIN_PERCENT) + 99n) / 100n;
  assert.equal(dataOf(tx).resourceFee.toString(), resource.toString());
  assert.equal(BigInt(tx.fee), resource + 300_000n, "the resource fee once, and the inclusion bid");
  const left = Number(tx.timeBounds?.maxTime) - Math.floor(Date.now() / 1000);
  assert.ok(left >= 118 && left <= 121, `valid for about 120 seconds, was ${left}`);
  // What the payer must have on hand is the bid, not the price.
  assert.equal(await maxFeeOf(server, [priced(1), priced(2)]), 2n * (12_000n + 300_000n));
});

test("a send the network answered try again later is sent again unchanged and lands once", async () => {
  const { server, sent } = sending(["busy", "busy", "ok"]);
  const out = await sendPriced(server, TESTNET, payer, priced(1), { pause: async () => {} });
  assert.equal(out.outcome.status, "SUCCESS");
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map((t) => t.toXDR())).size, 1);
});

test("mainnet is never signed for", async () => {
  const { server, sent } = sending();
  await assert.rejects(sendPriced(server, MAINNET, payer, priced(1)), /only reads from mainnet/);
  assert.equal(sent.length, 0);
});

test("a run that stops part way says what landed and that running the command again is safe", async () => {
  const { server, sent } = sending(["ok", "refused"]);
  const txs = [priced(1), priced(2), priced(3)];
  await assert.rejects(sendPlan(server, TESTNET, payer, txs, "extension"), (e: unknown) => {
    assert.ok(e instanceof RentStopped);
    const first = hashOf(sent[0] as Transaction);
    assert.deepEqual(e.hashes, [first]);
    assert.equal(e.unknown, undefined);
    assert.match(
      e.message,
      new RegExp(`^The extension stopped after 1 of 3 transactions landed \\(${first}\\)\\.`),
    );
    assert.match(e.message, /txBadAuth|result code|Submission refused/);
    assert.match(e.message, /Run the same command again/);
    return true;
  });
  const failing = sending(["failed"]);
  await assert.rejects(
    sendPlan(failing.server, TESTNET, payer, [priced(1)], "restore"),
    (e: unknown) =>
      e instanceof Error &&
      e.message.includes(
        `The restore stopped after 0 of 1 transactions landed. The restore failed on the network (${hashOf(failing.sent[0] as Transaction)}).`,
      ),
  );
  const ok = sending();
  const landed = await sendPlan(ok.server, TESTNET, payer, [priced(1), priced(2)], "extension");
  assert.deepEqual(landed.hashes, ok.sent.map(hashOf));
  assert.equal(landed.feeCharged, 2468n);
  assert.equal(landed.landedAt.get(k(2).toXDR("base64")), 77);
});

test("an unknown outcome is carried with its hash so the person can look it up", () => {
  const e = new RentStopped("extension", ["a"], 2, new TransactionUnknown("deadbeef", 80, 120));
  assert.equal(e.unknown, "deadbeef");
  assert.match(e.message, /deadbeef/);
  assert.match(e.message, /Run the same command again/);
});

test("reads run with a limit and come back in the order they were asked", async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3, 6, 7], 3, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n));
    inFlight--;
    return n * 2;
  });
  assert.deepEqual(out, [10, 2, 8, 4, 6, 12, 14]);
  assert.equal(peak, 3);
  assert.deepEqual(await mapLimit([], 4, async (n: number) => n), []);
});

const limits = {
  footprintEntries: 400,
  diskReadEntries: 200,
  writeEntries: 200,
  transactionBytes: 132_096,
};

/** A node whose every entry costs 150 XLM: three together are over what a plain transaction declares. */
function costly(): { server: rpc.Server; sims: number[] } {
  const sims: number[] = [];
  const server = {
    simulateTransaction: async (tx: Transaction) => {
      const fp = dataOf(tx).resources.footprint;
      const asked = [...fp.readOnly, ...fp.readWrite];
      sims.push(asked.length);
      return {
        minResourceFee: String(BigInt(asked.length) * 1_500_000_000n),
        transactionData: new SorobanDataBuilder().setFootprint(asked, []),
        events: [],
      };
    },
  } as unknown as rpc.Server;
  return { server, sims };
}

test("entries that fit one transaction by every limit are one transaction, whatever the fee", async () => {
  const { server, sims } = costly();
  const keys = Array.from({ length: 12 }, (_, i) => k(i + 1));
  const txs = await packTransactions(
    server,
    TESTNET,
    { kind: "extend", extendTo: 100 },
    keys,
    limits,
  );
  assert.equal(txs.length, 1);
  assert.equal(txs[0]?.keys.length, 12);
  assert.ok(
    (txs[0]?.resourceFee ?? 0n) > 4_294_967_295n,
    "the fee is over what a plain transaction declares",
  );
  assert.deepEqual(sims, [12], "one simulation, nothing split");
});

test("entries over a real limit are split at that limit and at no other", () => {
  const keys = Array.from({ length: 7 }, (_, i) => k(i + 1));
  const sizes = (op: Parameters<typeof packByLimits>[0], l: typeof limits) =>
    packByLimits(op, keys, l).map((p) => p.length);
  const extend = { kind: "extend", extendTo: 5 } as const;
  const restore = { kind: "restore" } as const;
  assert.deepEqual(sizes(extend, { ...limits, footprintEntries: 3 }), [3, 3, 1]);
  assert.deepEqual(
    sizes(extend, { ...limits, writeEntries: 1, diskReadEntries: 1 }),
    [7],
    "an extension writes no entry of its own",
  );
  assert.deepEqual(sizes(restore, { ...limits, writeEntries: 2 }), [2, 2, 2, 1]);
  assert.deepEqual(sizes(restore, { ...limits, diskReadEntries: 4 }), [4, 3]);
  assert.deepEqual(sizes(restore, { ...limits, footprintEntries: 5 }), [5, 2]);
  // The transaction's size is a limit too: each key is a few dozen bytes.
  const size = keys[0]?.toXDR().length ?? 0;
  assert.deepEqual(sizes(extend, { ...limits, transactionBytes: 4096 + 2 * size }), [2, 2, 2, 1]);
  assert.deepEqual(sizes(extend, limits), [7]);
});

test("the limits are read from the network's configuration settings", async () => {
  const entry = (setting: xdr.ConfigSettingEntry) => ({
    key: "",
    val: xdr.LedgerEntryData.configSetting(setting),
  });
  const server = {
    getLedgerEntries: async () => ({
      entries: [
        entry(
          xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
            new xdr.ConfigSettingContractLedgerCostV0({
              ledgerMaxDiskReadEntries: 2000,
              ledgerMaxDiskReadBytes: 400000,
              ledgerMaxWriteLedgerEntries: 2000,
              ledgerMaxWriteBytes: 297000,
              txMaxDiskReadEntries: 200,
              txMaxDiskReadBytes: 200000,
              txMaxWriteLedgerEntries: 150,
              txMaxWriteBytes: 132096,
              feeDiskReadLedgerEntry: 781n,
              feeWriteLedgerEntry: 1250n,
              feeDiskRead1Kb: 223n,
              sorobanStateTargetSizeBytes: 7000000000n,
              rentFee1KbSorobanStateSizeLow: -17000n,
              rentFee1KbSorobanStateSizeHigh: 10000n,
              sorobanStateRentFeeGrowthFactor: 5000,
            }),
          ),
        ),
        entry(
          xdr.ConfigSettingEntry.configSettingContractLedgerCostExtV0(
            new xdr.ConfigSettingContractLedgerCostExtV0({
              txMaxFootprintEntries: 400,
              feeWrite1Kb: 437n,
            }),
          ),
        ),
        entry(
          xdr.ConfigSettingEntry.configSettingContractBandwidthV0(
            new xdr.ConfigSettingContractBandwidthV0({
              ledgerMaxTxsSizeBytes: 864000,
              txMaxSizeBytes: 132096,
              feeTxSize1Kb: 203n,
            }),
          ),
        ),
      ],
    }),
  };
  assert.deepEqual(await readTransactionLimits(server as never), {
    footprintEntries: 400,
    diskReadEntries: 200,
    writeEntries: 150,
    transactionBytes: 132096,
  });
});

test("a part the network still refuses after the limits is split in halves, and a part that costs more than a plain fee is not refused for it", async () => {
  const keys = Array.from({ length: 5 }, (_, i) => k(i + 1));
  const refused = pricing((asked) =>
    asked.length > 2 ? "footprint too large" : new SorobanDataBuilder().setFootprint(asked, []),
  );
  const txs = await packTransactions(
    refused.server,
    TESTNET,
    { kind: "extend", extendTo: 5 },
    keys,
    limits,
  );
  assert.deepEqual(txs.map((t) => t.keys.length).sort(), [1, 2, 2]);
});
