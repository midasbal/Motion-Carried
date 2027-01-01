import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Address,
  Keypair,
  type rpc,
  SorobanDataBuilder,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { draftSmartProposal } from "../accounts/proposal.js";
import { PINNED_TESTNET_CONTRACTS, pinnedContract } from "../accounts/registry.js";
import { type RuleView, readAccountRules } from "../accounts/rules.js";
import { ed25519Signer } from "../accounts/signers.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { readContract } from "../chain.js";
import { TESTNET } from "../network.js";
import { STANDING_ORDER_WASM_HASH } from "../orders/pin.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { ArchivedEntryError, archivedReadError, describeLedgerKey } from "./archived.js";
import { buildDependencies, type InstanceInfo } from "./dependencies.js";
import { horizonLedgers, planCode, planExtend, RentRefused } from "./extend.js";
import {
  classicHealthOf,
  dateOfLedger,
  LOW_SPENDABLE_STROOPS,
  pinResults,
  pinTargets,
  ruleExpiries,
  verdictOf,
} from "./health.js";
import { packTransactions } from "./price.js";
import { renderPrices } from "./render.js";
import { planRestore } from "./restore.js";
import { codeKey, instanceKey, readEntries } from "./ttl.js";
import { daysText, type EntryHealth, EXPIRING_SOON_LEDGERS } from "./types.js";

const DAY = 17_280;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const BATCH = StrKey.encodeContract(Buffer.alloc(32, 3));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 4));
const ACCOUNT_CODE = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const BATCH_CODE = "0117ad899cf91d63cc308fac7907771bbda6f9edc62a37b264331a9153f84a5f";
const THRESHOLD_CODE = pinnedContract(C.thresholdPolicy)?.wasmHash as string;
const x = (k: xdr.LedgerKey): string => k.toXDR("base64");

const rule = (over: Partial<RuleView> = {}): RuleView => ({
  id: 1,
  name: "payout XLM",
  scope: { kind: "call", contract: C.nativeAsset },
  validUntil: null,
  signers: [ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, 5))],
  policies: [{ address: C.thresholdPolicy, kind: "threshold" }],
  ...over,
});

const instances = (): Map<string, InstanceInfo> =>
  new Map<string, InstanceInfo>([
    [ACCOUNT, { kind: "wasm", wasmHash: ACCOUNT_CODE }],
    [C.thresholdPolicy, { kind: "wasm", wasmHash: THRESHOLD_CODE }],
    [C.ed25519Verifier, { kind: "wasm", wasmHash: pinnedContract(C.ed25519Verifier)?.wasmHash }],
    [C.nativeAsset, { kind: "stellar-asset" }],
    [BATCH, { kind: "wasm", wasmHash: BATCH_CODE }],
    [TOKEN, { kind: "wasm", wasmHash: "ab".repeat(32) }],
  ]);

// ------------------------------------------------------------------ dependency list

test("the dependency list names the account, every policy and verifier, the batch contract, a token and the stored data, once each", () => {
  const storage = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(ACCOUNT).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("ContextRuleData"), xdr.ScVal.scvU32(1)]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const temp = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(ACCOUNT).toScAddress(),
      key: xdr.ScVal.scvSymbol("scratch"),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
  const deps = buildDependencies({
    subject: ACCOUNT,
    smart: true,
    rules: [
      rule(),
      rule({
        id: 2,
        name: "batch",
        scope: { kind: "call", contract: BATCH },
        policies: [{ address: C.thresholdPolicy, kind: "threshold" }],
      }),
      rule({ id: 3, name: "token", scope: { kind: "call", contract: TOKEN } }),
    ],
    instances: instances(),
    // The footprint repeats the account's instance; a temporary entry has no rent; storage is added once.
    footprint: [instanceKey(ACCOUNT), codeKey(ACCOUNT_CODE), storage, storage, temp],
  });
  const keys = deps.map((d) => d.keyXdr);
  assert.equal(new Set(keys).size, keys.length, "no duplicates");
  const has = (kind: string, role: string, who: string): boolean =>
    deps.some(
      (d) => d.kind === kind && d.role === role && (d.address === who || d.codeHash === who),
    );
  assert.ok(has("contract-instance", "account", ACCOUNT));
  assert.ok(has("contract-code", "account", ACCOUNT_CODE));
  assert.ok(has("contract-instance", "policy", C.thresholdPolicy));
  assert.ok(has("contract-code", "policy", THRESHOLD_CODE));
  assert.ok(has("contract-instance", "verifier", C.ed25519Verifier));
  assert.ok(has("contract-instance", "batch", BATCH));
  assert.ok(has("contract-code", "batch", BATCH_CODE));
  assert.ok(has("contract-instance", "token", C.nativeAsset));
  assert.ok(has("contract-instance", "token", TOKEN));
  assert.ok(has("contract-code", "token", "ab".repeat(32)));
  assert.ok(
    !deps.some((d) => d.kind === "contract-code" && d.address === C.nativeAsset),
    "a Stellar Asset Contract has no code entry",
  );
  const stored = deps.filter((d) => d.role === "storage");
  assert.equal(stored.length, 1);
  assert.match(stored[0]?.label ?? "", /treasury account storage ContextRuleData\(1\)/);
  assert.ok(!deps.some((d) => d.keyXdr === x(temp)), "a temporary entry is not a dependency");
});

test("a classic account or a lone contract has no treasury dependencies: only its own instance and code", () => {
  const deps = buildDependencies({
    subject: C.thresholdPolicy,
    smart: false,
    rules: [],
    instances: instances(),
    footprint: [],
  });
  assert.deepEqual(
    deps.map((d) => d.kind),
    ["contract-instance", "contract-code"],
  );
  assert.equal(deps[0]?.label, "threshold policy");
});

test("a contract whose instance cannot be read lists its instance, and its code only when the product pins it", () => {
  const lost = new Map<string, InstanceInfo>([
    [ACCOUNT, { kind: "unreadable" }],
    [C.thresholdPolicy, { kind: "unreadable" }],
  ]);
  const deps = buildDependencies({
    subject: ACCOUNT,
    smart: true,
    rules: [rule({ scope: { kind: "default" } })],
    instances: lost,
    footprint: [],
  });
  assert.ok(deps.some((d) => d.address === ACCOUNT && d.kind === "contract-instance"));
  assert.ok(!deps.some((d) => d.role === "account" && d.kind === "contract-code"));
  assert.ok(
    deps.some((d) => d.role === "policy" && d.kind === "contract-code"),
    "pinned code is known",
  );
});

// ------------------------------------------------------------------ a scripted network

interface Net {
  server: rpc.Server;
  ledger: number;
  /** Entries that exist live, by key, with their last live ledger. */
  live: Map<string, number>;
  /** Entries that are archived. */
  archived: Set<string>;
  sims: { op: string; keys: number }[];
  /** Most keys one transaction may hold before the network refuses it. */
  limit: number;
}

function net(
  over: { live?: [xdr.LedgerKey, number][]; archived?: xdr.LedgerKey[]; limit?: number } = {},
): Net {
  const n: Net = {
    ledger: 1_000_000,
    live: new Map((over.live ?? []).map(([k, u]) => [x(k), u])),
    archived: new Set((over.archived ?? []).map(x)),
    sims: [],
    limit: over.limit ?? 1000,
    server: undefined as unknown as rpc.Server,
  };
  n.server = {
    getLatestLedger: async () => ({ sequence: n.ledger }),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: n.ledger,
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
        const until = n.live.get(x(k));
        return until === undefined ? [] : [{ key: k, val: {}, liveUntilLedgerSeq: until }];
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
      const op = env.operations[0]?.body.type ?? "";
      const data = env.ext.sorobanData;
      const fp = data.resources.footprint;
      const keys = [...fp.readOnly, ...fp.readWrite];
      n.sims.push({ op, keys: keys.length });
      if (keys.length > n.limit) return { error: "footprint too large" };
      if (op === "restoreFootprint") {
        const missing = keys.find((k) => !n.archived.has(x(k)) && !n.live.has(x(k)));
        if (missing) return { error: "Missing entry to restore for key" };
      }
      return {
        minResourceFee: String(1000 * keys.length),
        transactionData: new SorobanDataBuilder(data),
        events: [],
      };
    },
  } as unknown as rpc.Server;
  return n;
}

const dep = (label: string, key: xdr.LedgerKey) => ({
  label,
  role: "policy" as const,
  kind: "contract-instance" as const,
  keyXdr: x(key),
});
const k1 = instanceKey(C.thresholdPolicy);
const k2 = instanceKey(C.spendingLimitPolicy);
const k3 = codeKey(THRESHOLD_CODE);
const k4 = codeKey("11".repeat(32));

test("an entry is live, expiring soon, archived or missing, as the network and a restore simulation say", async () => {
  const n = net({
    live: [
      [k1, 1_000_000 + 100 * DAY],
      [k2, 1_000_000 + 5 * DAY],
    ],
    archived: [k3],
  });
  const r = await readEntries(n.server, TESTNET, [
    dep("a", k1),
    dep("b", k2),
    dep("c", k3),
    dep("d", k4),
  ]);
  assert.deepEqual(
    r.entries.map((e) => e.state),
    ["live", "expiring", "archived", "missing"],
  );
  assert.equal(r.entries[0]?.ledgersLeft, 100 * DAY);
  assert.equal(r.entries[1]?.daysLeft, 5);
  assert.equal(r.entries[2]?.liveUntil, undefined);
  assert.equal(EXPIRING_SOON_LEDGERS, 30 * DAY);
});

test("exactly 30 days left is live and one ledger less is expiring soon", async () => {
  const n = net({
    live: [
      [k1, 1_000_000 + 30 * DAY],
      [k2, 1_000_000 + 30 * DAY - 1],
    ],
  });
  const r = await readEntries(n.server, TESTNET, [dep("a", k1), dep("b", k2)]);
  assert.deepEqual(
    r.entries.map((e) => e.state),
    ["live", "expiring"],
  );
});

// ------------------------------------------------------------------ prices and packing

test("a batch the network refuses is split in halves until each part is accepted, and priced from simulation", async () => {
  const keys = ["01", "02", "03", "04", "05"].map((h) => codeKey(h.repeat(32)));
  const n = net({ live: keys.map((k) => [k, 2_000_000]), limit: 2 });
  const txs = await packTransactions(n.server, TESTNET, { kind: "extend", extendTo: 5000 }, keys);
  assert.equal(txs.length, 3, "5 entries with a limit of 2 need 3 transactions: 2, 2, 1");
  assert.deepEqual(txs.map((t) => t.keys.length).sort(), [1, 2, 2]);
  assert.equal(txs[0]?.resourceFee, BigInt(1000 * (txs[0]?.keys.length ?? 0)));
  assert.equal(txs[0]?.baseFee, 100n);
  assert.equal(txs[0]?.total, (txs[0]?.resourceFee ?? 0n) + 100n);
  // One accepted batch is one simulation: nothing is split when it fits.
  const m = net({ live: keys.map((k) => [k, 2_000_000]) });
  assert.equal(
    (await packTransactions(m.server, TESTNET, { kind: "extend", extendTo: 5 }, keys)).length,
    1,
  );
  assert.equal(m.sims.length, 1);
});

test("an entry the network refuses on its own is raised, not skipped", async () => {
  const n = net({ live: [[k1, 2_000_000]], limit: 0 });
  await assert.rejects(
    packTransactions(n.server, TESTNET, { kind: "extend", extendTo: 5 }, [k1]),
    /footprint too large/,
  );
});

// ------------------------------------------------------------------ extend and restore plans

const archivalSettings = {
  maxEntryTtl: 3_110_400,
  minTemporaryTtl: 720,
  minPersistentTtl: 120_960,
};

test("a horizon beyond the network's maximum is refused with the maximum named", () => {
  assert.equal(horizonLedgers(90, archivalSettings), 90 * DAY);
  assert.equal(horizonLedgers(179, archivalSettings), 179 * DAY);
  assert.throws(
    () => horizonLedgers(180, archivalSettings),
    (e: unknown) => {
      assert.ok(e instanceof RentRefused);
      assert.match(e.message, /at most 3,110,400 ledgers \(179 days from now\).*--days 179/);
      return true;
    },
  );
  assert.throws(() => horizonLedgers(0, archivalSettings), /above zero/);
});

test("the extend planner touches only entries below the horizon and leaves the others alone", async () => {
  const n = net({
    live: [
      [k1, 1_000_000 + 7 * DAY],
      [k2, 1_000_000 + 100 * DAY],
      [k3, 1_000_000 + 40 * DAY],
    ],
    archived: [k4],
  });
  const read = await readEntries(n.server, TESTNET, [
    dep("a", k1),
    dep("b", k2),
    dep("c", k3),
    dep("d", k4),
  ]);
  const plan = await planExtend(n.server, TESTNET, read.entries, 90, archivalSettings);
  assert.deepEqual(
    plan.entries.map((e) => e.label),
    ["a", "c"],
  );
  assert.deepEqual(
    plan.leftAlone.map((e) => e.label),
    ["b"],
  );
  assert.deepEqual(
    plan.unreachable.map((e) => e.label),
    ["d"],
  );
  assert.equal(plan.extendTo, 90 * DAY);
  assert.equal(plan.perEntry, undefined, "own prices only when asked for");
  const each = await planExtend(n.server, TESTNET, read.entries, 90, archivalSettings, {
    perEntry: true,
  });
  assert.deepEqual(each.perEntry, { [x(k1)]: 1100n, [x(k3)]: 1100n });
  assert.equal(plan.txs.length, 1);
  assert.equal(plan.total, 2000n + 100n);
  assert.equal(plan.code, planCode("extend", [x(k1), x(k3)], 90 * DAY));
  assert.match(plan.code, /^[0-9a-f]{8}$/);
  // The code depends on what is touched and how far.
  assert.notEqual(plan.code, planCode("extend", [x(k1), x(k3)], 91 * DAY));
  assert.notEqual(plan.code, planCode("restore", [x(k1), x(k3)], 90 * DAY));
});

test("with every entry past the horizon there is nothing to extend and nothing is simulated", async () => {
  const n = net({ live: [[k1, 1_000_000 + 120 * DAY]] });
  const read = await readEntries(n.server, TESTNET, [dep("a", k1)]);
  n.sims.length = 0;
  const plan = await planExtend(n.server, TESTNET, read.entries, 90, archivalSettings);
  assert.equal(plan.entries.length, 0);
  assert.equal(plan.txs.length, 0);
  assert.equal(plan.total, 0n);
  assert.equal(n.sims.length, 0);
});

test("an entry within a day of the horizon counts as there and is not extended again", async () => {
  const n = net({
    live: [
      [k1, 1_000_000 + 89 * DAY - 1],
      [k2, 1_000_000 + 89 * DAY],
      [k3, 1_000_000 + 90 * DAY - 1],
    ],
  });
  const read = await readEntries(n.server, TESTNET, [dep("a", k1), dep("b", k2), dep("c", k3)]);
  const plan = await planExtend(n.server, TESTNET, read.entries, 90, archivalSettings);
  assert.deepEqual(
    plan.entries.map((e) => e.label),
    ["a"],
  );
  assert.deepEqual(
    plan.leftAlone.map((e) => e.label),
    ["b", "c"],
  );
  assert.equal(daysText(plan.leftAlone[1]?.daysLeft ?? 0), "89.9", "never written as 90");
});

test("the restore plan covers the archived entries only, with their keys in the read-write footprint", async () => {
  const n = net({ live: [[k1, 1_000_000 + 7 * DAY]], archived: [k3, k4] });
  const read = await readEntries(n.server, TESTNET, [dep("a", k1), dep("c", k3), dep("d", k4)]);
  n.sims.length = 0;
  const plan = await planRestore(n.server, TESTNET, read.entries);
  assert.deepEqual(
    plan.entries.map((e) => e.label),
    ["c", "d"],
  );
  assert.equal(plan.txs.length, 1);
  assert.equal(plan.txs[0]?.operation.kind, "restore");
  const data = xdr.SorobanTransactionData.fromXDR(plan.txs[0]?.data ?? "", "base64");
  assert.equal(data.resources.footprint.readOnly.length, 0);
  assert.deepEqual(data.resources.footprint.readWrite.map(x).sort(), [x(k3), x(k4)].sort());
  assert.deepEqual(n.sims, [{ op: "restoreFootprint", keys: 2 }]);
});

test("with nothing archived the restore plan is empty, sends no simulation and has no price", async () => {
  const n = net({ live: [[k1, 1_000_000 + 7 * DAY]] });
  const read = await readEntries(n.server, TESTNET, [dep("a", k1)]);
  n.sims.length = 0;
  const plan = await planRestore(n.server, TESTNET, read.entries);
  assert.equal(plan.entries.length, 0);
  assert.equal(plan.total, 0n);
  assert.equal(n.sims.length, 0);
});

// ------------------------------------------------------------------ the verdict line

const entry = (state: EntryHealth["state"], daysLeft?: number): EntryHealth => ({
  label: "x",
  role: "policy",
  kind: "contract-instance",
  keyXdr: `k${state}${daysLeft ?? ""}`,
  state,
  ...(daysLeft === undefined
    ? {}
    : { liveUntil: 1_000_000 + daysLeft * DAY, ledgersLeft: daysLeft * DAY, daysLeft }),
});
const ctx = {
  ledger: 1_000_000,
  ms: Date.UTC(2026, 11, 19, 12),
  ledgerSeconds: 5,
  target: ACCOUNT,
};

test("the verdict is healthy, needs extending by a date, or archived and needs restoring, the worst one first", () => {
  assert.equal(
    verdictOf([entry("live", 100), entry("live", 120.5)], ctx).line,
    "healthy for the 2 entries listed: every one has at least 100 days left (earliest ends 2027-03-29)",
  );
  assert.equal(
    verdictOf([entry("live", 100)], ctx).line,
    "healthy for the 1 entry listed: it has at least 100 days left (earliest ends 2027-03-29)",
  );
  assert.equal(
    verdictOf([entry("live", 100), entry("expiring", 7), entry("expiring", 20)], ctx).line,
    "needs extending by 2026-12-26: 2 entries have under 30 days left",
  );
  assert.equal(
    verdictOf([entry("expiring", 7)], ctx).line,
    "needs extending by 2026-12-26: 1 entry has under 30 days left",
  );
  const archived = verdictOf([entry("expiring", 7), entry("archived"), entry("archived")], ctx);
  assert.equal(archived.kind, "archived");
  assert.equal(
    archived.line,
    `archived and needs restoring: 2 entries, x, x (carried restore ${ACCOUNT} --key NAME)`,
  );
  const many = verdictOf(
    ["a", "b", "c", "d", "e"].map((label) => ({ ...entry("archived"), label })),
    ctx,
  );
  assert.equal(
    many.line,
    `archived and needs restoring: 5 entries, a, b, c and 2 more (carried restore ${ACCOUNT} --key NAME)`,
  );
  assert.equal(verdictOf([entry("live", 100), entry("missing")], ctx).kind, "missing");
  assert.equal(verdictOf([entry("live", 100), entry("expiring", 3)], ctx).kind, "needs-extending");
  assert.equal(dateOfLedger(1_000_000 + DAY, ctx), "2026-12-20");
});

// ------------------------------------------------------------------ rule expiries and pins

test("rule expiries are the linter's findings about rules that ended or end soon, and nothing else", () => {
  const rules: RuleView[] = [
    rule({
      id: 0,
      name: "governance",
      scope: { kind: "call", contract: ACCOUNT },
      validUntil: 1_000_000 + 10 * DAY,
    }),
    rule({ id: 1, name: "old payout", validUntil: 999_000 }),
    rule({ id: 2, name: "fine", validUntil: null }),
  ];
  const found = ruleExpiries(rules, { account: ACCOUNT, ledger: 1_000_000 });
  const codes = found.map((f) => f.code).sort();
  assert.deepEqual(codes, ["governance-expiry-soon", "rule-expired"]);
  assert.deepEqual(ruleExpiries([rule()], { account: ACCOUNT, ledger: 1_000_000 }), []);
});

test("pinned-code results: the pinned code passes, a changed one is a warning, an unreadable one is not a pass", () => {
  const targets = pinTargets(
    ACCOUNT,
    true,
    [rule(), rule({ id: 2, scope: { kind: "call", contract: BATCH } })],
    instances(),
  );
  const roles = targets.map((t) => t.target.role);
  assert.deepEqual(roles, ["account", "policy", "verifier", "batch"]);
  const hashes = {
    [ACCOUNT]: ACCOUNT_CODE,
    [C.thresholdPolicy]: THRESHOLD_CODE,
    [C.ed25519Verifier]: pinnedContract(C.ed25519Verifier)?.wasmHash as string,
    [BATCH]: BATCH_CODE,
  };
  assert.ok(pinResults(targets, hashes).every((r) => r.ok));
  const changed = pinResults(targets, { ...hashes, [C.thresholdPolicy]: "ff".repeat(32) });
  assert.equal(changed.find((r) => r.role === "policy")?.ok, false);
  assert.match(changed.find((r) => r.role === "policy")?.message ?? "", /now runs code/);
  const gone = pinResults(targets, { ...hashes, [BATCH]: undefined as never });
  assert.equal(gone.find((r) => r.role === "batch")?.ok, false);
  assert.deepEqual(pinTargets(C.thresholdPolicy, false, [], instances()), []);
  assert.ok(PINNED_TESTNET_CONTRACTS.length > 0);
});

test("a standing order policy is named for what it is in the pinned code list, by its kind or by the code it runs, at any address", () => {
  const ORDER = "CDKJ4PVD6KCMLQM7LNAKZXXJ2YX4IEBQYM5LNXNVNIEHFLHQQMAFNMEI";
  const byKind = pinTargets(
    ACCOUNT,
    true,
    [rule({ id: 3, policies: [{ address: ORDER, kind: "standing-order" }] })],
    instances(),
  );
  assert.equal(byKind.find((t) => t.target.address === ORDER)?.label, "standing order policy");
  const withCode = new Map(instances());
  withCode.set(ORDER, { kind: "wasm", wasmHash: STANDING_ORDER_WASM_HASH });
  const byCode = pinTargets(
    ACCOUNT,
    true,
    [rule({ id: 3, policies: [{ address: ORDER, kind: "unknown" } as never] })],
    withCode,
  );
  assert.equal(byCode.find((t) => t.target.address === ORDER)?.label, "standing order policy");
  const results = pinResults(byKind, {
    [ACCOUNT]: ACCOUNT_CODE,
    [ORDER]: STANDING_ORDER_WASM_HASH,
  });
  assert.equal(results.find((r) => r.address === ORDER)?.ok, true);
  assert.match(
    results.find((r) => r.address === ORDER)?.message ?? "",
    /The standing order policy runs/,
  );
  // Other policies keep the name the registry gives them.
  assert.equal(
    pinTargets(ACCOUNT, true, [rule()], instances()).find((t) => t.target.role === "policy")?.label,
    pinnedContract(C.thresholdPolicy)?.name,
  );
});

// ------------------------------------------------------------------ the classic case

const account = (over: Record<string, unknown> = {}) => ({
  balances: [
    { asset_type: "native", balance: "10.0000000", selling_liabilities: "0.0000000" },
    { asset_type: "credit_alphanum4", balance: "5.0000000" },
  ],
  subentry_count: 3,
  signers: [
    { key: "GM", type: "ed25519_public_key" },
    { key: "GA", type: "ed25519_public_key" },
  ],
  data_attr: {},
  ...over,
});

test("a classic account has no rent: its reserve, subentries and spendable balance are shown instead", () => {
  const h = classicHealthOf("GM", "testnet", account(), 5_000_000n);
  assert.equal(h.kind, "classic");
  assert.equal(h.minimumBalance, 25_000_000n, "(2 + 3 subentries) x 0.5 XLM");
  assert.equal(h.spendable, 75_000_000n);
  assert.deepEqual(h.subentries, {
    total: 3,
    signers: 1,
    trustlines: 1,
    data: 0,
    offersAndOther: 1,
  });
  assert.equal(h.verdict.kind, "healthy");
  assert.match(h.verdict.line, /^healthy: a classic account has no rent/);
});

test("sponsorship moves the minimum, and a balance near or below it is a warning, never healthy", () => {
  const sponsored = classicHealthOf(
    "GM",
    "testnet",
    account({ num_sponsored: 2, num_sponsoring: 1 }),
    5_000_000n,
  );
  assert.equal(sponsored.minimumBalance, BigInt(2 + 3 + 1 - 2) * 5_000_000n);
  const low = classicHealthOf(
    "GM",
    "testnet",
    account({ balances: [{ asset_type: "native", balance: "3.0000000" }] }),
    5_000_000n,
  );
  assert.ok(low.spendable < LOW_SPENDABLE_STROOPS && low.spendable >= 0n);
  assert.match(low.verdict.line, /^low balance/);
  const under = classicHealthOf(
    "GM",
    "testnet",
    account({ balances: [{ asset_type: "native", balance: "1.0000000" }] }),
    5_000_000n,
  );
  assert.match(under.verdict.line, /^below its reserve/);
});

// ------------------------------------------------------------------ the archived entry is named

const archivedKey = codeKey(THRESHOLD_CODE);
const preamble = (): { minResourceFee: string; transactionData: SorobanDataBuilder } => ({
  minResourceFee: "6600000",
  transactionData: new SorobanDataBuilder().setFootprint(
    [],
    [instanceKey(C.thresholdPolicy), archivedKey],
  ),
});

test("an archived entry is a typed error that names the entry and the restore command", () => {
  const e = archivedReadError(
    { restorePreamble: preamble() },
    "Reading get_threshold",
    C.thresholdPolicy,
  );
  assert.ok(e instanceof ArchivedEntryError);
  assert.equal(e.entries.length, 2);
  assert.deepEqual(
    e.entries.map((r) => r.kind),
    ["contract-instance", "contract-code"],
  );
  assert.equal(e.entries[0]?.address, C.thresholdPolicy);
  assert.equal(e.entries[1]?.codeHash, THRESHOLD_CODE);
  assert.match(e.message, new RegExp(`the threshold policy \\(${C.thresholdPolicy}\\)`));
  assert.match(e.message, /the threshold policy code \(f72a11de/);
  assert.equal(e.restoreFee, "6600000");
  assert.equal(e.restoreCommand, `carried restore ${C.thresholdPolicy} --key NAME`);
  assert.ok(e.message.includes(e.restoreCommand));
  assert.match(e.message, /about 6600000 stroops \(0\.66 XLM\)/);
  // Without a contract to name, the command carries the ledger keys.
  const bare = archivedReadError({ restorePreamble: preamble() }, "This call");
  assert.match(
    bare?.restoreCommand ?? "",
    /^carried restore --ledger-key \S+ --ledger-key \S+ --key NAME$/,
  );
  assert.equal(archivedReadError({ minResourceFee: "1" }, "x"), undefined);
});

test("describing keys uses the pinned names, and names what it cannot know by its address or hash", () => {
  const unknown = describeLedgerKey(codeKey("77".repeat(32)));
  assert.equal(unknown.label, "contract code");
  assert.equal(describeLedgerKey(codeKey(BATCH_CODE)).label, "batch payout contract code");
  assert.equal(describeLedgerKey(codeKey(ACCOUNT_CODE)).label, "treasury account code");
  assert.equal(describeLedgerKey(instanceKey(C.nativeAsset)).label, "native asset contract (XLM)");
  assert.equal(describeLedgerKey(instanceKey(BATCH)).label, "contract");
});

function archivedNode(): rpc.Server {
  return {
    getAccount: async () => new Account(Keypair.random().publicKey(), "1"),
    simulateTransaction: async () => ({
      result: { retval: xdr.ScVal.scvU32(1), auth: [] },
      restorePreamble: preamble(),
      events: [],
    }),
  } as unknown as rpc.Server;
}

test("readContract and readAccountRules throw the typed error when the simulation asks for a restore", async () => {
  await assert.rejects(
    readContract(
      archivedNode(),
      TESTNET,
      Keypair.random().publicKey(),
      C.thresholdPolicy,
      "get_threshold",
      [],
    ),
    (e: unknown) => {
      assert.ok(e instanceof ArchivedEntryError);
      assert.equal(e.restoreCommand, `carried restore ${C.thresholdPolicy} --key NAME`);
      return true;
    },
  );
  await assert.rejects(
    readAccountRules(
      archivedNode(),
      TESTNET,
      TESTNET_POLICIES,
      ACCOUNT,
      Keypair.random().publicKey(),
    ),
    (e: unknown) => {
      assert.ok(e instanceof ArchivedEntryError);
      assert.equal(e.restoreCommand, `carried restore ${ACCOUNT} --key NAME`);
      assert.match(e.message, /the threshold policy \(CAZ2/);
      return true;
    },
  );
});

test("drafting a proposal against an archived entry throws the typed error with the treasury's restore command", async () => {
  await assert.rejects(
    draftSmartProposal(archivedNode(), TESTNET, {
      account: ACCOUNT,
      sourceAccount: Keypair.random().publicKey(),
      wasmHash: ACCOUNT_CODE,
      call: { contract: C.nativeAsset, function: "transfer", args: [] },
      ruleIds: 1,
    } as never),
    (e: unknown) => {
      assert.ok(e instanceof ArchivedEntryError);
      assert.equal(e.restoreCommand, `carried restore ${ACCOUNT} --key NAME`);
      assert.match(
        e.message,
        /^This call needs entries that have been archived and must be restored first: the threshold policy \(/,
      );
      return true;
    },
  );
});

test("on a page the rent prices name the page's own control before the command, and the command line keeps its command", () => {
  const h = {
    subject: ACCOUNT,
    horizonDays: 90,
    extend: { plan: { entries: [1], txs: [{ keys: [1], total: 5n }], total: 5n } },
    restore: { plan: { entries: [1], txs: [{ keys: [1], total: 5n }], total: 5n } },
  } as unknown as Parameters<typeof renderPrices>[0];
  const web = renderPrices(h, "web").join("\n");
  assert.ok(web.indexOf("Extend or restore rent") < web.indexOf("carried extend"));
  assert.match(web, /Or on the command line: carried extend /);
  assert.match(web, /Or on the command line: carried restore /);
  const cli = renderPrices(h).join("\n");
  assert.match(cli, /^ {6}carried extend .*--key NAME {3}\(anyone can extend/m);
  assert.doesNotMatch(cli, /Extend or restore rent/);
});

test("on the rent page itself the prices name the parts that exist there, never a control it does not have", () => {
  const h = {
    subject: ACCOUNT,
    horizonDays: 90,
    extend: { plan: { entries: [1], txs: [{ keys: [1], total: 5n }], total: 5n } },
    restore: { plan: { entries: [1], txs: [{ keys: [1], total: 5n }], total: 5n } },
  } as unknown as Parameters<typeof renderPrices>[0];
  const own = renderPrices(h, "rent-page").join("\n");
  assert.match(own, /On this page: the Extend part, below/);
  assert.match(own, /On this page: the Restore part, below/);
  assert.doesNotMatch(own, /Extend or restore rent/);
});
