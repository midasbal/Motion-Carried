import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  TESTNET_CONTRACTS as C,
  checkAccount,
  ed25519Signer,
  lintRules,
  type PolicyView,
  type PoolClient,
  type RuleView,
  type SignerRef,
} from "@motion-carried/core";
import { type Horizon, Keypair, StrKey } from "@stellar/stellar-sdk";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { classicStatus, smartStatus } from "../treasuries.js";
import { check, treasuryList } from "./check.js";

const NOW = 1_800_000_000;
const treasury = Keypair.random();
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];

interface Shape {
  readonly master: number;
  readonly signers: readonly (readonly [Keypair, number])[];
  readonly t: readonly [number, number, number];
}

/** The weak shape of the live run: the account's own key at weight 1 and three keys at weight 1. */
const WEAK: Shape = { master: 1, signers: keys.map((k) => [k, 1] as const), t: [1, 1, 2] };

function horizonOf(s: Shape, missing: readonly string[] = []): Horizon.Server {
  return {
    loadAccount: async (id: string) => {
      if (missing.includes(id))
        throw Object.assign(new Error("not found"), { response: { status: 404 } });
      return {
        accountId: () => treasury.publicKey(),
        sequenceNumber: () => "100",
        signers: [
          { key: treasury.publicKey(), weight: s.master, type: "ed25519_public_key" },
          ...s.signers.map(([k, w]) => ({
            key: k.publicKey(),
            weight: w,
            type: "ed25519_public_key",
          })),
        ],
        thresholds: { low_threshold: s.t[0], med_threshold: s.t[1], high_threshold: s.t[2] },
        flags: {},
        balances: [
          { asset_type: "native", balance: "500.0000000", selling_liabilities: "0.0000000" },
        ],
        subentry_count: 3,
        num_sponsoring: 0,
        num_sponsored: 0,
      };
    },
  } as unknown as Horizon.Server;
}

const ioOf = (out: string[], err: string[] = []): Io => ({
  out: (t: string) => void out.push(t),
  err: (t: string) => void err.push(t),
  terminal: undefined,
  stdinLine: async () => {
    throw new Error("no input");
  },
});

const emptyPool = {
  list: async () => ({ items: [] }),
  listAll: async () => ({ items: [], truncated: false }),
} as unknown as PoolClient;

function run(
  s: Shape,
  positionals: string[],
  options: Record<string, unknown>,
  g: { network?: string } = {},
) {
  const err: string[] = [];
  const out: string[] = [];
  const io = ioOf(out, err);
  const ctx = makeContext(
    { pool: "http://pool.test", json: true, ...g },
    io,
    {},
    {
      now: () => NOW,
      client: () => emptyPool,
      horizon: () => horizonOf(s),
    },
  );
  return { err, out, go: () => check.run({ positionals, options } as never, ctx) };
}

// biome-ignore lint/suspicious/noExplicitAny: a parsed answer of the command under test
const json = (r: { out: string[] }): Record<string, any> => JSON.parse(r.out.join(""));

test("--fix lists the fixable findings with a number, the change in words and the combined fix", async () => {
  const r = run(WEAK, [treasury.publicKey()], { fix: true });
  assert.equal(await r.go(), 0);
  const j = json(r);
  assert.deepEqual(
    j.fixes.map((f: { kind: string; number: number }) => [f.number, f.kind]),
    [
      [1, "master"],
      [2, "alone"],
      [3, "low"],
    ],
  );
  assert.ok(j.fixes.every((f: { status: string }) => f.status === "ready"));
  assert.equal(j.all.status, "ready");
  assert.match(j.fixes[0].steps[0], /own key weight from 1 to 0/);
  assert.match(j.fixes[1].why, /strict majority/);
});

test("--fix N --dry-run previews that one fix through govern classic and creates nothing", async () => {
  const r = run(WEAK, [treasury.publicKey(), "1"], { fix: true, "dry-run": true });
  assert.equal(await r.go(), 0);
  const j = json(r);
  assert.equal(j.dryRun, true);
  assert.equal(j.critical, false);
  assert.match(j.changeId, /^[0-9a-f]{12}$/);
  assert.deepEqual(j.after.thresholds, { low: 1, medium: 1, high: 2 });
  assert.match(r.err.join(""), /Fix 1: Switch off the account's own key/);
  assert.match(r.err.join(""), /Who must approve/);
});

test("--fix all --dry-run previews the combined change: thresholds worked out on the keys that are left", async () => {
  const r = run(WEAK, [treasury.publicKey(), "all"], { fix: true, "dry-run": true });
  assert.equal(await r.go(), 0);
  const j = json(r);
  assert.deepEqual(j.after.thresholds, { low: 2, medium: 2, high: 2 });
  assert.equal(j.operations.length, 1);
});

test("a fix that would lock the account is refused with the reason, and creates nothing", async () => {
  const lock: Shape = { master: 2, signers: [[keys[0] as Keypair, 1]], t: [1, 2, 2] };
  const listed = run(lock, [treasury.publicKey()], { fix: true });
  await listed.go();
  assert.equal(json(listed).fixes[0].status, "refused");
  const r = run(lock, [treasury.publicKey(), "1"], { fix: true, "dry-run": true });
  await assert.rejects(
    r.go(),
    /Refused, nothing was created[\s\S]*nobody could ever sign a payment/,
  );
});

test("an unknown fix number is a usage error that names the choices", async () => {
  const r = run(WEAK, [treasury.publicKey(), "9"], { fix: true, "dry-run": true });
  await assert.rejects(r.go(), /There is no fix "9"\. Choose 1, 2, 3 or all/);
});

test("--fix on mainnet is refused (read only), while the plain check still works there", async () => {
  const fix = run(WEAK, [treasury.publicKey()], { fix: true }, { network: "mainnet" });
  await assert.rejects(fix.go(), /--fix is not available on the mainnet/);
  const plain = run(WEAK, [treasury.publicKey()], {}, { network: "mainnet" });
  assert.equal(await plain.go(), 0);
  assert.equal(json(plain).fixable, 0);
});

test("the plain check says how many findings can be fixed", async () => {
  const r = run(WEAK, [treasury.publicKey()], {});
  await r.go();
  assert.equal(json(r).fixable, 3);
});

test("a dead signer found by the lookup is a note with the command, not a numbered fix", async () => {
  const four: Shape = {
    master: 0,
    signers: [...keys.map((k) => [k, 1] as const), [Keypair.random(), 1]],
    t: [2, 2, 2],
  };
  const dead = (four.signers[0] as readonly [Keypair, number])[0].publicKey();
  const err: string[] = [];
  const out: string[] = [];
  const io = ioOf(out, err);
  const base = horizonOf(four, [dead]);
  const ctx = makeContext(
    { pool: "http://pool.test", json: true },
    io,
    {},
    {
      now: () => NOW,
      client: () => emptyPool,
      horizon: () => base,
    },
  );
  // the treasury itself is found; the one signer's own account is not
  await check.run({ positionals: [treasury.publicKey()], options: { fix: true } } as never, ctx);
  const j = JSON.parse(out.join(""));
  assert.equal(j.fixes.length, 0);
  const note = j.needsPerson.find((n: { code: string }) => n.code === "signer-without-account");
  assert.match(note.next, new RegExp(`--remove-signer ${dead}`));
});

// ---------------------------------------------------------------- treasury list

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const person = (n: number): SignerRef =>
  ed25519Signer(
    C.ed25519Verifier,
    Keypair.fromRawEd25519Seed(Buffer.from(raw(100 + n))).rawPublicKey(),
  );
const thr = (n: number): PolicyView => ({
  address: C.thresholdPolicy,
  kind: "threshold",
  threshold: n,
  policyId: 0,
});
const rule = (id: number, scope: RuleView["scope"], who: number[], t: number): RuleView => ({
  id,
  name: `rule ${id}`,
  scope,
  validUntil: null,
  signers: who.map(person),
  signerIds: who,
  policies: [thr(t)],
});

test("treasury list marks a smart treasury whose setup rule 0 still stands as not safe to fund", () => {
  const ctx = { account: ACCOUNT, ledger: 5_000_000 };
  const governance = rule(1, { kind: "call", contract: ACCOUNT }, [1, 2, 3], 3);
  const handover = smartStatus(
    ACCOUNT,
    lintRules([rule(0, { kind: "default" }, [9], 1), governance], ctx),
  );
  assert.equal(handover.safeToFund, false);
  assert.match(
    handover.mark ?? "",
    /^NOT SAFE TO FUND: setup rule 0 still stands \(carried govern remove-rule C[A-Z0-9]+ --rule 0/,
  );
  assert.ok(handover.findings.some((f) => f.code === "bootstrap-rule-weaker"));
  const finished = smartStatus(ACCOUNT, lintRules([governance], ctx));
  assert.equal(finished.safeToFund, true);
  assert.equal(finished.mark, undefined);
});

test("treasury list does not call a treasury safe while a Default rule 0 stands, at any strength", () => {
  const ctx = { account: ACCOUNT, ledger: 5_000_000 };
  const governance = rule(1, { kind: "call", contract: ACCOUNT }, [1], 1);
  const status = smartStatus(
    ACCOUNT,
    lintRules([rule(0, { kind: "default" }, [9], 1), governance], ctx),
  );
  assert.equal(status.safeToFund, false);
  assert.match(status.mark ?? "", /^NOT SAFE TO FUND: setup rule 0 still stands/);
  assert.ok(status.findings.some((f) => f.code === "bootstrap-rule-standing"));
});

test("treasury list does not call a treasury safe while any error finding stands", () => {
  const ctx = { account: ACCOUNT, ledger: 5_000_000 };
  const ended = { ...rule(1, { kind: "call", contract: ACCOUNT }, [1, 2, 3], 2), validUntil: 10 };
  const status = smartStatus(ACCOUNT, lintRules([ended], ctx));
  assert.equal(status.safeToFund, false);
  assert.match(
    status.mark ?? "",
    /^NOT SAFE TO FUND: No active rule can authorize calls to the account itself/,
  );
});

test("treasury list marks a classic account with a critical finding, with that finding as the reason", () => {
  const weak = checkAccount({
    id: "GACCOUNT",
    signers: [
      { key: "GA", weight: 3, type: "ed25519_public_key" },
      { key: "GB", weight: 1, type: "ed25519_public_key" },
      { key: "GC", weight: 1, type: "ed25519_public_key" },
    ],
    thresholds: { low: 1, medium: 2, high: 3 },
  });
  const s = classicStatus(weak.findings);
  assert.equal(s.safeToFund, false);
  assert.match(s.mark ?? "", /^NOT SAFE TO FUND: .*meets the medium threshold of 2 alone/);
  const sound = checkAccount({
    id: "GACCOUNT",
    signers: ["GA", "GB", "GC"].map((key) => ({ key, weight: 1, type: "ed25519_public_key" })),
    thresholds: { low: 2, medium: 2, high: 2 },
  });
  assert.equal(classicStatus(sound.findings).safeToFund, true);
});

test("treasury list reads the chain for a treasury on this network and notes plainly what it did not read", async (testContext) => {
  const dir = mkdtempSync(join(tmpdir(), "carried-list-"));
  testContext.after(() => rmSync(dir, { recursive: true, force: true }));
  const { rememberTreasury } = await import("../treasuries.js");
  const payees = join(dir, "payees");
  rememberTreasury(payees, {
    network: "testnet",
    address: treasury.publicKey(),
    name: "weak",
    added: NOW,
  });
  rememberTreasury(payees, {
    network: "mainnet",
    address: Keypair.random().publicKey(),
    added: NOW,
  });
  const out: string[] = [];
  const io = ioOf(out);
  const ctx = makeContext(
    { json: true },
    io,
    {},
    { now: () => NOW, horizon: () => horizonOf(WEAK) },
  );
  await treasuryList.run({ positionals: [], options: { "payees-dir": payees } } as never, ctx);
  const j = JSON.parse(out.join("")) as {
    treasuries: { network: string; safeToFund: boolean | null; note?: string }[];
  };
  const t = j.treasuries.find((x) => x.network === "testnet");
  assert.equal(t?.safeToFund, false);
  const m = j.treasuries.find((x) => x.network === "mainnet");
  assert.equal(m?.safeToFund, null);
  assert.match(m?.note ?? "", /mainnet treasury/);
  const o: string[] = [];
  const offline = makeContext({ json: true, offline: true }, ioOf(o), {});
  await treasuryList.run({ positionals: [], options: { "payees-dir": payees } } as never, offline);
  assert.match(o.join(""), /not checked: offline/);
});
