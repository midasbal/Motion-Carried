import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ExtendPlan,
  extendPlanText,
  MAINNET,
  plain,
  RentRefused,
  type RestorePlan,
  TESTNET,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { forgetPageKey } from "./execute.js";
import { loadRent, planRentExtend, planRentRestore, rentCore, sendRent } from "./rent.js";

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const entry = (label: string, over: Record<string, unknown> = {}) =>
  ({ label, state: "live", daysLeft: 12.34, address: CONTRACT, ...over }) as never;
const settings = { maxEntryTtl: 6_000_000, minTemporaryTtl: 16, minPersistentTtl: 120_960 };

/** An app whose payer already exists on the network, so the faucet is never asked. */
function app(balance = "500.0000000"): AppEnv {
  const horizon = {
    loadAccount: async () => ({ balances: [{ asset_type: "native", balance }], subentry_count: 0 }),
  };
  return {
    network: TESTNET,
    readers: { rpc: {} as never, horizon: horizon as never },
  } as unknown as AppEnv;
}

/** Hand the page's core calls canned answers for one test and put the real ones back after it. */
async function withCore<T>(answers: Partial<typeof rentCore>, run: () => Promise<T>): Promise<T> {
  const saved = { ...rentCore };
  Object.assign(rentCore, answers);
  forgetPageKey();
  try {
    return await run();
  } finally {
    Object.assign(rentCore, saved);
    forgetPageKey();
  }
}

const extendPlan = (over: Partial<ExtendPlan> = {}): ExtendPlan => ({
  horizonDays: 90,
  extendTo: 1_555_200,
  entries: [entry("account instance"), entry("policy code")],
  leftAlone: [],
  unreachable: [],
  txs: [{ keys: ["a", "b"], total: 40_000n }] as never,
  total: 40_000n,
  code: "1a2b3c4d",
  ...over,
});

test("a horizon the network refuses is told as days, not as a command line option", async () => {
  await withCore(
    {
      readRentSubject: async () => ({ entries: [entry("a")], settings }) as never,
      planExtend: async () => {
        throw new RentRefused("--days 9999 is above what the network allows: use at most 180.");
      },
    },
    async () => {
      await assert.rejects(planRentExtend(app(), CONTRACT, 9999), (e: Error) => {
        assert.match(e.message, /days: 9999 is above/);
        assert.doesNotMatch(e.message, /--days/);
        return true;
      });
    },
  );
  await assert.rejects(planRentExtend(app(), CONTRACT, 0), /number of days above zero/);
});

test("an extend plan with nothing to do says so, with what was left alone and what cannot be reached, and sends nothing", async () => {
  await withCore(
    {
      readRentSubject: async () => ({ entries: [], settings }) as never,
      planExtend: async () =>
        extendPlan({ entries: [], leftAlone: [entry("x")], unreachable: [entry("y"), entry("z")] }),
    },
    async () => {
      const plan = await planRentExtend(app(), CONTRACT, 90);
      assert.deepEqual(plan.entries, []);
      assert.equal(plan.text, "");
      assert.match(
        plan.nothing ?? "",
        /^Nothing to extend: every live entry of C.* 90 days or past it/,
      );
      assert.match(plan.nothing ?? "", /\(1 left alone\)/);
      assert.match(plan.nothing ?? "", /Nothing was sent\./);
      assert.match(
        plan.nothing ?? "",
        /2 archived or missing entries cannot be extended: restore them first/,
      );
    },
  );
});

test("an extend plan is worded by the core function the command line uses, with the price and the entries", async () => {
  const plan = extendPlan();
  await withCore(
    {
      readRentSubject: async () => ({ entries: [entry("a")], settings }) as never,
      planExtend: async () => plan,
      maxFeeOf: async () => 7_000n,
    },
    async () => {
      const shown = await planRentExtend(app(), CONTRACT, 90);
      assert.equal(shown.kind, "extend");
      assert.equal(shown.code, "1a2b3c4d");
      assert.deepEqual(shown.entries, ["account instance", "policy code"]);
      assert.equal(shown.horizonDays, 90);
      assert.equal(shown.mostCharged, 7_000n);
      const said = plain(
        extendPlanText(
          plan,
          CONTRACT,
          "a key made in this page after you confirm, funded from the test network's faucet",
          7_000n,
        ),
        { keep: "\n" },
      );
      assert.equal(shown.text, said);
    },
  );
});

test("a restore plan with nothing archived says every entry is live and how long the earliest has", async () => {
  await withCore(
    {
      readRentSubject: async () =>
        ({
          entries: [entry("a", { daysLeft: 40.26 }), entry("b", { daysLeft: 11.94 })],
          settings,
        }) as never,
      planRestore: async () =>
        ({ entries: [], txs: [], total: 0n, code: "deadbeef" }) as RestorePlan,
    },
    async () => {
      const plan = await planRentRestore(app(), CONTRACT);
      assert.deepEqual(plan.entries, []);
      assert.match(
        plan.nothing ?? "",
        /^Nothing is archived: every entry is live, the earliest has 11\.9 days left\. Nothing was sent\.$/,
      );
    },
  );
});

test("the rent page reads a contract through the same health text as the command line, and on the main network only reads", async () => {
  await withCore(
    {
      readTreasuryHealth: async () => ({ kind: "contract" }) as never,
      renderTreasuryHealth: () => "Rent health\nall entries live\u202e",
      readRentSubject: async () =>
        ({
          entries: [entry("a"), entry("b", { state: "archived", daysLeft: undefined })],
          settings,
        }) as never,
    },
    async () => {
      const view = await loadRent(app(), CONTRACT);
      assert.equal(view.archived, 1);
      assert.ok(view.health.includes("all entries live"), "the health text is the core renderer's");
      assert.ok(!view.health.includes("\u202e"), "and a direction mark is made visible");
      assert.equal(view.address, CONTRACT);
      assert.match(view.command, /^carried extend C.* --key NAME$/);
    },
  );
});

test("on the main network the rent page says rent is read only there and suggests no command that refuses it", async () => {
  await withCore(
    {
      readTreasuryHealth: async () => ({ kind: "contract" }) as never,
      renderTreasuryHealth: () => "Rent health",
      readRentSubject: async () => ({ entries: [entry("a")], settings }) as never,
    },
    async () => {
      const view = await loadRent({ ...app(), network: MAINNET } as AppEnv, CONTRACT);
      assert.match(view.readOnly ?? "", /^Rent is read only on the main network/);
      // `carried extend` and `carried restore` refuse the main network, so the page must not send anyone to them.
      assert.doesNotMatch(view.readOnly ?? "", /--network mainnet|carried (extend|restore)/);
    },
  );
});

test("an extend that landed says what was sent and the days the chain shows after; one that fell short is an error that names the entries", async () => {
  const plan = {
    kind: "extend" as const,
    address: CONTRACT,
    text: "plan",
    code: "1a2b3c4d",
    price: "0.004 XLM",
    entries: ["account instance"],
    horizonDays: 90,
    mostCharged: 1n,
    extendPlan: extendPlan({ entries: [entry("account instance")] }),
  };
  await withCore(
    {
      runExtend: async (_s, _n, _p, _k, onSent) => {
        onSent?.({ outcome: { hash: "ab".repeat(32) } } as never, 0);
        return {
          hashes: ["ab".repeat(32)],
          feeCharged: 30_000n,
          short: [],
          after: [entry("account instance", { daysLeft: 90.5 })],
        } as never;
      },
    },
    async () => {
      const lines: string[] = [];
      const done = await sendRent(app(), plan, "1a2b3c4d", (l) => lines.push(l));
      assert.deepEqual(done.hashes, ["ab".repeat(32)]);
      assert.equal(done.fee, 30_000n);
      assert.equal(done.daysAfter, 90.5);
      assert.match(
        done.lines[0] ?? "",
        /^Extended 1 entries in 1 transaction; the network charged/,
      );
      assert.match(
        done.lines.at(-1) ?? "",
        /New horizon: every extended entry now has at least 90\.5 days left \(asked for 90\)/,
      );
      assert.ok(lines.some((l) => l.startsWith("Sent transaction 1: https://stellar.expert/")));
    },
  );
  await withCore(
    {
      runExtend: async () =>
        ({
          hashes: ["cd".repeat(32)],
          feeCharged: 1n,
          short: [entry("policy code")],
          after: [],
        }) as never,
    },
    async () => {
      await assert.rejects(
        sendRent(app(), plan, "1a2b3c4d"),
        /transactions landed \((cd){32}\) but 1 entries still have less than 90 days left: policy code/,
      );
    },
  );
});

test("a restore that landed says the entries are live again and whether more were archived behind them; one that left entries archived is an error", async () => {
  const restorePlan: RestorePlan = {
    entries: [entry("a", { state: "archived" })],
    txs: [] as never,
    total: 9_000n,
    code: "feedf00d",
  };
  const plan = {
    kind: "restore" as const,
    address: CONTRACT,
    text: "plan",
    code: "feedf00d",
    price: "0.0009 XLM",
    entries: ["a"],
    mostCharged: 1n,
    restorePlan,
  };
  await withCore(
    {
      runRestore: async () =>
        ({
          hashes: ["ef".repeat(32)],
          feeCharged: 5_000n,
          stillArchived: [],
          daysAfter: 7.5,
        }) as never,
      readRentSubject: async () =>
        ({ entries: [entry("b", { state: "archived", daysLeft: undefined })], settings }) as never,
    },
    async () => {
      const done = await sendRent(app(), plan, "feedf00d");
      assert.equal(done.moreArchived, 1);
      assert.match(done.lines.join("\n"), /Restored 1 entries in 1 transaction/);
      assert.match(done.lines.join("\n"), /Every restored entry is live again with 7\.5 days left/);
      assert.match(
        done.lines.join("\n"),
        /1 more entries are archived now that the rest could be read/,
      );
    },
  );
  await withCore(
    {
      runRestore: async () =>
        ({
          hashes: [],
          feeCharged: 0n,
          stillArchived: [entry("a")],
          daysAfter: undefined,
        }) as never,
    },
    async () => {
      await assert.rejects(sendRent(app(), plan, "feedf00d"), /1 entries are still not live: a/);
    },
  );
  await assert.rejects(
    sendRent(app(), { ...plan, restorePlan: undefined }, "feedf00d"),
    /nothing in this plan to send/,
  );
});

test("a payer that cannot carry the plan is refused before anything is sent", async () => {
  const plan = {
    kind: "extend" as const,
    address: CONTRACT,
    text: "plan",
    code: "1a2b3c4d",
    price: "x",
    entries: ["a"],
    horizonDays: 90,
    mostCharged: 40_000_000n,
    extendPlan: extendPlan({ total: 40_000_000n }),
  };
  let sent = 0;
  await withCore(
    {
      runExtend: async () => {
        sent += 1;
        return {} as never;
      },
    },
    async () => {
      await assert.rejects(sendRent(app("1.0000000"), plan, "1a2b3c4d"), /Nothing was sent\.$/);
    },
  );
  assert.equal(sent, 0);
});
