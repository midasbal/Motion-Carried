import assert from "node:assert/strict";
import { test } from "node:test";
import { codeKey, instanceKey } from "@motion-carried/core";
import {
  Account,
  Asset,
  type Horizon,
  Keypair,
  type rpc,
  SorobanDataBuilder,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { extend } from "./extend.js";
import { health } from "./health.js";
import { assertWithinMaxPrice, tokensToCheck } from "./rent-shared.js";
import { restore } from "./restore.js";

const DAY = 17_280;
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));
const CODE = "5a".repeat(32);
const payer = Keypair.random();

interface World {
  ledger: number;
  /** Key (XDR) to last live ledger. */
  live: Map<string, number>;
  archived: Set<string>;
  sent: string[];
  server: rpc.Server;
  horizon: Horizon.Server;
}

const x = (k: xdr.LedgerKey): string => k.toXDR("base64");

function instanceEntry(k: xdr.LedgerKey, until: number): unknown {
  if (k.type !== "contractData") return undefined;
  return {
    key: k,
    liveUntilLedgerSeq: until,
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
        contract: k.contractData.contract,
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(
              Buffer.from(CODE, "hex") as never,
            ),
            storage: null,
          }),
        ),
      }),
    ),
  };
}

function world(opts: { instanceDays: number; codeDays?: number; archivedCode?: boolean }): World {
  const w: World = {
    ledger: 2_000_000,
    live: new Map(),
    archived: new Set(),
    sent: [],
    server: undefined as unknown as rpc.Server,
    horizon: undefined as unknown as Horizon.Server,
  };
  w.live.set(x(instanceKey(CONTRACT)), w.ledger + opts.instanceDays * DAY);
  if (opts.archivedCode) w.archived.add(x(codeKey(CODE)));
  else w.live.set(x(codeKey(CODE)), w.ledger + (opts.codeDays ?? 170) * DAY);
  w.server = {
    getLatestLedger: async () => ({ sequence: w.ledger }),
    getAccount: async () => new Account(payer.publicKey(), "7"),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: w.ledger,
      entries: keys.flatMap((k): unknown[] => {
        if (k.type === "configSetting") {
          return [
            {
              key: k,
              val: {
                type: "configSetting",
                configSetting: {
                  type: "configSettingStateArchival",
                  stateArchivalSettings: {
                    maxEntryTtl: 3_110_400,
                    minTemporaryTtl: 720,
                    minPersistentTtl: 120_960,
                  },
                },
              },
            },
          ];
        }
        const until = w.live.get(x(k));
        if (until === undefined) return [];
        return k.type === "contractData"
          ? [instanceEntry(k, until)]
          : [{ key: k, val: {}, liveUntilLedgerSeq: until }];
      }),
    }),
    simulateTransaction: async (tx: {
      toEnvelope(): {
        v1: {
          tx: {
            operations: { body: { type: string } }[];
            ext: { sorobanData: xdr.SorobanTransactionData };
          };
        };
      };
    }) => {
      const env = tx.toEnvelope().v1.tx;
      const op = env.operations[0]?.body.type;
      if (op === "invokeHostFunction")
        return { error: "HostError: Error(WasmVm, MissingValue)", events: [] };
      const fp = env.ext.sorobanData.resources.footprint;
      const keys = [...fp.readOnly, ...fp.readWrite];
      if (
        op === "restoreFootprint" &&
        keys.some((k) => !w.archived.has(x(k)) && !w.live.has(x(k)))
      ) {
        return { error: "Missing entry to restore for key" };
      }
      return {
        minResourceFee: String(2000 * keys.length),
        transactionData: new SorobanDataBuilder(env.ext.sorobanData),
        events: [],
      };
    },
    _simulateTransaction: async () => ({ id: "1", latestLedger: w.ledger }),
    sendTransaction: async (tx: {
      hash(): Uint8Array;
      toEnvelope(): {
        v1: {
          tx: {
            operations: { body: { type: string; extendFootprintTtlOp?: { extendTo: number } } }[];
            ext: { sorobanData: xdr.SorobanTransactionData };
          };
        };
      };
    }) => {
      const hash = Buffer.from(tx.hash()).toString("hex");
      w.sent.push(hash);
      const env = tx.toEnvelope().v1.tx;
      const body = env.operations[0]?.body;
      const fp = env.ext.sorobanData.resources.footprint;
      w.ledger += 2;
      if (body?.type === "extendFootprintTtl") {
        for (const k of fp.readOnly)
          w.live.set(x(k), w.ledger + (body.extendFootprintTtlOp?.extendTo ?? 0));
      }
      if (body?.type === "restoreFootprint") {
        for (const k of fp.readWrite) {
          w.archived.delete(x(k));
          w.live.set(x(k), w.ledger + 120_960);
        }
      }
      return { status: "PENDING", hash };
    },
    getTransaction: async () => ({
      status: "SUCCESS",
      ledger: w.ledger,
      resultXdr: { feeCharged: 4321n },
    }),
  } as unknown as rpc.Server;
  w.horizon = {
    loadAccount: async () => ({
      accountId: () => payer.publicKey(),
      balances: [
        { asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000" },
      ],
      subentry_count: 0,
      signers: [],
      thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    }),
  } as unknown as Horizon.Server;
  return w;
}

function quiet(opts: { stdin?: string[]; terminal?: boolean } = {}): {
  io: Io;
  err: string[];
  out: string[];
} {
  const err: string[] = [];
  const out: string[] = [];
  const stdin = opts.stdin ?? [];
  return {
    err,
    out,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: opts.terminal ? { ask: async () => "no" } : undefined,
      stdinLine: async () => {
        const l = stdin.shift();
        if (l === undefined) throw new Error("no input");
        return l;
      },
    },
  };
}

const ctxFor = (
  t: ReturnType<typeof quiet>,
  w: World,
  g: { json?: boolean; network?: string } = {},
) => makeContext(g, t.io, {}, { rpc: () => w.server, horizon: () => w.horizon });

const argsOf = (positionals: string[], options: Record<string, unknown> = {}) =>
  ({ positionals, options }) as never;

const planCodeIn = (err: string[]): string =>
  /plan code ([0-9a-f]{8})/.exec(err.join(""))?.[1] ?? "";

test("health prints the verdict first, then the prices, then the entries", async () => {
  const w = world({ instanceDays: 6 });
  const t = quiet();
  assert.equal(await health.run(argsOf([CONTRACT], { days: 90 }), ctxFor(t, w)), 0);
  const text = t.out.join("");
  const at = (s: string): number => text.indexOf(s);
  assert.match(
    text.split("\n")[0] ?? "",
    /^needs extending by \d{4}-\d{2}-\d{2}: 1 entry has under 30 days left$/,
  );
  assert.ok(at("Prices (from simulation") > 0);
  assert.ok(at("Prices (from simulation") < at("Entries ("), "prices come before the entries");
  assert.match(text, /Extend to 90 days: 1 entry in 1 transaction, 0\.00021 XLM/);
  assert.match(text, /Restore: nothing is archived\./);
  assert.match(text, /carried extend C[A-Z0-9]+ --days 90 --key NAME/);
  assert.match(text, /Anyone|anyone can extend/);
});

test("health says archived and needs restoring, with the restore price, when an entry is archived", async () => {
  const w = world({ instanceDays: 100, archivedCode: true });
  const t = quiet();
  await health.run(argsOf([CONTRACT]), ctxFor(t, w));
  const text = t.out.join("");
  assert.match(
    text.split("\n")[0] ?? "",
    /^archived and needs restoring: 1 entry, .+ \(carried restore C/,
  );
  assert.match(text, /Restore: 1 entry in 1 transaction, 0\.00021 XLM/);
});

test("health with --json carries the verdict, the entries and the prices as data", async () => {
  const w = world({ instanceDays: 100 });
  const t = quiet();
  await health.run(argsOf([CONTRACT]), ctxFor(t, w, { json: true }));
  const j = JSON.parse(t.out.join("")) as {
    verdict: { kind: string; line: string };
    entries: { state: string; keyXdr: string }[];
    extend: { plan: { total: string } };
  };
  assert.equal(j.verdict.kind, "healthy");
  assert.equal(j.entries.length, 2);
  assert.equal(j.extend.plan.total, "0");
});

test("health on a classic account says it has no rent and shows its reserve", async () => {
  const w = world({ instanceDays: 100 });
  const horizon = {
    loadAccount: async () => ({
      balances: [{ asset_type: "native", balance: "20.0000000", selling_liabilities: "0.0000000" }],
      subentry_count: 2,
      signers: [{ key: "GA", type: "ed25519_public_key" }],
    }),
    ledgers: () => ({
      order: () => ({
        limit: () => ({
          call: async () => ({ records: [{ base_reserve_in_stroops: 5_000_000 }] }),
        }),
      }),
    }),
  } as unknown as Horizon.Server;
  const t = quiet();
  const ctx = makeContext({}, t.io, {}, { rpc: () => w.server, horizon: () => horizon });
  assert.equal(await health.run(argsOf([payer.publicKey()]), ctx), 0);
  const text = t.out.join("");
  assert.match(text, /A classic account has no rent: nothing to extend or restore/);
  assert.match(text, /Minimum balance +2\.0 XLM|Minimum balance +2 XLM/);
  assert.match(text.split("\n")[0] ?? "", /^healthy: a classic account has no rent/);
});

test("health on mainnet asks for an RPC instead of guessing one", async () => {
  const w = world({ instanceDays: 100 });
  const t = quiet();
  const ctx = makeContext({ network: "mainnet" }, t.io, {}, { horizon: () => w.horizon });
  await assert.rejects(health.run(argsOf([CONTRACT]), ctx), /no default Soroban RPC.*--rpc URL/);
});

test("extend --dry-run shows the price and the plan code, sends nothing and needs no key", async () => {
  const w = world({ instanceDays: 6 });
  const t = quiet();
  assert.equal(
    await extend.run(
      argsOf([CONTRACT], { "dry-run": true, days: 90 }),
      ctxFor(t, w, { json: true }),
    ),
    0,
  );
  const text = t.err.join("");
  assert.match(text, /^Extend C\w+ to 90 days \(plan code [0-9a-f]{8}\)\n\nPrice: 0\.00021 XLM/);
  assert.match(text, /Anyone can extend any entry/);
  assert.equal(w.sent.length, 0);
  assert.equal(JSON.parse(t.out.join("")).dryRun, true);
});

test("extend asks for the typed plan code: no terminal and no --expect, --yes and a wrong code all send nothing", async () => {
  const w = world({ instanceDays: 6 });
  const secret = payer.secret();
  const run = async (options: Record<string, unknown>) => {
    const t = quiet({ stdin: [secret] });
    try {
      await extend.run(argsOf([CONTRACT], { "key-stdin": true, ...options }), ctxFor(t, w));
      return { error: "", err: t.err.join("") };
    } catch (e) {
      return { error: (e as Error).message, err: t.err.join("") };
    }
  };
  const bare = await run({});
  assert.match(bare.error, /There is no terminal to confirm on\. Add --expect [0-9a-f]{8}/);
  assert.doesNotMatch(bare.error, /or --yes/);
  assert.match(bare.err, /Price: /, "the price was shown before the refusal");
  const yes = await run({ yes: true });
  assert.match(yes.error, /--yes is not accepted for this action/);
  const wrong = await run({ expect: "deadbeef" });
  assert.match(wrong.error, /--expect deadbeef does not match/);
  assert.equal(w.sent.length, 0, "nothing was sent by any of them");
});

test("extend with the right code sends the fewest transactions and shows the new horizon", async () => {
  const w = world({ instanceDays: 6 });
  const before = [...w.live.values()];
  const dry = quiet();
  await extend.run(argsOf([CONTRACT], { "dry-run": true }), ctxFor(dry, w));
  const code = planCodeIn(dry.err);
  const t = quiet({ stdin: [payer.secret()] });
  const status = await extend.run(
    argsOf([CONTRACT], { "key-stdin": true, expect: code, days: 90 }),
    ctxFor(t, w, { json: true }),
  );
  assert.equal(status, 0);
  assert.equal(w.sent.length, 1, "one transaction for the one entry below the horizon");
  const j = JSON.parse(t.out.join("")) as {
    leastDaysLeft: number;
    feeCharged: string;
    transactions: string[];
  };
  assert.ok(j.leastDaysLeft >= 89, `the instance now has ${j.leastDaysLeft} days`);
  assert.equal(j.feeCharged, "4321");
  assert.equal(j.transactions.length, 1);
  // The code entry (170 days) was left alone.
  assert.ok([...w.live.values()].includes(before[1] as number));
});

test("extend with every entry past the horizon says so, sends nothing and asks for no key", async () => {
  const w = world({ instanceDays: 120 });
  const t = quiet();
  assert.equal(await extend.run(argsOf([CONTRACT], { days: 90 }), ctxFor(t, w)), 0);
  assert.match(
    t.out.join(""),
    /Nothing to extend: every live entry of C\w+ is already within a day of 90 days or past it\. Nothing was sent\./,
  );
  assert.equal(w.sent.length, 0);
});

test("extend and restore are refused on mainnet in the product's read-only words", async () => {
  const w = world({ instanceDays: 6 });
  for (const command of [extend, restore]) {
    const t = quiet();
    const ctx = makeContext(
      { network: "mainnet" },
      t.io,
      {},
      { rpc: () => w.server, horizon: () => w.horizon },
    );
    await assert.rejects(
      command.run(argsOf([CONTRACT], { rpc: "http://localhost:1" }), ctx),
      /Signing and submitting are disabled on mainnet\. This product only reads from mainnet\./,
    );
  }
});

test("a horizon past the network's maximum is a usage error naming the maximum", async () => {
  const w = world({ instanceDays: 6 });
  const t = quiet();
  await assert.rejects(
    extend.run(argsOf([CONTRACT], { "dry-run": true, days: 400 }), ctxFor(t, w)),
    /at most 3,110,400 ledgers \(179 days from now\)/,
  );
});

test("restore with nothing archived says so, sends nothing and asks for no key", async () => {
  const w = world({ instanceDays: 100 });
  const t = quiet();
  assert.equal(await restore.run(argsOf([CONTRACT]), ctxFor(t, w)), 0);
  assert.match(
    t.out.join(""),
    /^Nothing is archived: every entry is live, the earliest has 100\.0 days left\. Nothing was sent\./,
  );
  assert.equal(w.sent.length, 0);
});

test("restore of an archived entry shows the price first, needs the code, and the entry is live again after", async () => {
  const w = world({ instanceDays: 100, archivedCode: true });
  const dry = quiet();
  await restore.run(argsOf([CONTRACT], { "dry-run": true }), ctxFor(dry, w));
  const text = dry.err.join("");
  assert.match(text, /^Restore C\w+ \(plan code [0-9a-f]{8}\)\n\nPrice: 0\.00021 XLM/);
  assert.match(
    text,
    /a restored entry gets the network's minimum time to live, 7 days|minimum time to live, 7 days/i,
  );
  assert.equal(w.sent.length, 0);
  const noCode = quiet({ stdin: [payer.secret()] });
  await assert.rejects(
    restore.run(argsOf([CONTRACT], { "key-stdin": true, yes: true }), ctxFor(noCode, w)),
    /--yes is not accepted/,
  );
  assert.equal(w.sent.length, 0);
  const t = quiet({ stdin: [payer.secret()] });
  await restore.run(
    argsOf([CONTRACT], { "key-stdin": true, expect: planCodeIn(dry.err) }),
    ctxFor(t, w, { json: true }),
  );
  assert.equal(w.sent.length, 1);
  const j = JSON.parse(t.out.join("")) as { restored: boolean; daysAfter: number };
  assert.equal(j.restored, true);
  assert.ok(Math.round(j.daysAfter) === 7);
  assert.equal(w.archived.size, 0);
});

test("restore takes a ledger key and refuses a key that has no rent", async () => {
  const w = world({ instanceDays: 100, archivedCode: true });
  const key = x(codeKey(CODE));
  const t = quiet();
  await restore.run(argsOf([], { "ledger-key": [key], "dry-run": true }), ctxFor(t, w));
  assert.match(t.err.join(""), /Restore the entry named by --ledger-key \(plan code [0-9a-f]{8}\)/);
  const account = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: payer.xdrAccountId() }),
  );
  await assert.rejects(
    restore.run(argsOf([], { "ledger-key": [x(account)] }), ctxFor(quiet(), w)),
    /Only contract data and contract code entries have rent/,
  );
});

test("extend says what the payer must have on hand, and --max-price refuses a plan that costs more before a key is asked for", async () => {
  const w = world({ instanceDays: 6 });
  const dry = quiet();
  await extend.run(argsOf([CONTRACT], { "dry-run": true, days: 90 }), ctxFor(dry, w));
  assert.match(
    dry.err.join(""),
    /On hand: the payer needs up to [\d.]+ XLM \([\d,]+ stroops\) to submit it \(the fee bid; the unused part is refunded\)\./,
  );
  const t = quiet({ stdin: [payer.secret()] });
  await assert.rejects(
    extend.run(argsOf([CONTRACT], { "key-stdin": true, "max-price": "1", days: 90 }), ctxFor(t, w)),
    /more than --max-price 1 stroops\. Nothing was sent\./,
  );
  assert.equal(w.sent.length, 0);
  const ok = quiet();
  assert.equal(
    await extend.run(
      argsOf([CONTRACT], { "max-price": "999999999", "dry-run": true, days: 90 }),
      ctxFor(ok, w),
    ),
    0,
  );
});

test("--max-price is a whole number of stroops and a plan at the ceiling passes", () => {
  assertWithinMaxPrice({}, 10n ** 12n);
  assertWithinMaxPrice({ "max-price": "5000" }, 5000n);
  assert.throws(
    () => assertWithinMaxPrice({ "max-price": "5000" }, 5001n),
    /more than --max-price 5000/,
  );
  for (const bad of ["1.5", "-3", "ten", ""]) {
    assert.throws(() => assertWithinMaxPrice({ "max-price": bad }, 1n), /whole number of stroops/);
  }
});

test("tokens to check come from --token as a contract or CODE:ISSUER and from the pool's books with --pool-tokens", async () => {
  const w = world({ instanceDays: 100 });
  const issuer = Keypair.random().publicKey();
  const asset = Asset.fromOperation(
    xdr.Asset.fromXDR(new Asset("USDC", issuer).toXDRObject().toXDR()),
  );
  const token = StrKey.encodeContract(Buffer.alloc(32, 12));
  const t = quiet();
  const client = { movements: async () => [{ asset: `USDC:${issuer}` }, { asset: "native" }] };
  const ctx = makeContext(
    {},
    t.io,
    {},
    { rpc: () => w.server, horizon: () => w.horizon, client: () => client as never },
  );
  const got = await tokensToCheck(
    ctx,
    { token: [token, `USDC:${issuer}`], "pool-tokens": true },
    CONTRACT,
  );
  assert.ok(got.includes(token));
  assert.ok(got.includes(asset.contractId(ctx.network.passphrase)));
  assert.equal(new Set(got).size, got.length, "each token once");
  assert.deepEqual(await tokensToCheck(ctx, {}, CONTRACT), []);
  await assert.rejects(tokensToCheck(ctx, { token: ["not a token"] }, CONTRACT), /is not a token/);
});
