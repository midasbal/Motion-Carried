import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, type Transaction } from "@stellar/stellar-sdk";
import { parseArgs, UsageError } from "../args.js";
import { GLOBAL_OPTIONS, makeContext } from "../context.js";
import type { Io } from "../io.js";
import { MINIMUM_COST, saveKey } from "../keystore.js";
import { treasuryCarryover } from "./carryover.js";
import {
  criticalGate,
  parseClassicSigner,
  resolveCreateClassic,
  treasuryCreateClassic,
} from "./create-classic.js";

const G = (): string => Keypair.random().publicKey();
const tmp = (): string => mkdtempSync(join(tmpdir(), "carried-create-"));
// Create remembers the treasury it made: in a folder of the tests', never in the runner's own.
process.env.CARRIED_PAYEES_DIR = join(tmp(), "payees");

async function keysWith(names: Record<string, Keypair>): Promise<string> {
  const dir = join(tmp(), "keys");
  for (const [n, kp] of Object.entries(names)) {
    await saveKey(dir, n, kp, "correct horse battery", 1, { cost: MINIMUM_COST });
  }
  return dir;
}

test("a signer is NAME:WEIGHT or G:WEIGHT, the weight defaults to 1, anything else is explained", async () => {
  const ana = Keypair.random();
  const dir = await keysWith({ ana });
  try {
    const k = G();
    assert.deepEqual(parseClassicSigner(`${k}:3`, dir), { key: k, weight: 3 });
    assert.deepEqual(parseClassicSigner(k, dir), { key: k, weight: 1 });
    assert.deepEqual(parseClassicSigner("ana:2", dir), {
      key: ana.publicKey(),
      weight: 2,
      label: "ana",
    });
    assert.equal(parseClassicSigner("ana", dir).weight, 1);
    assert.throws(() => parseClassicSigner("nobody:1", dir), /neither a G address nor a key/);
    assert.throws(() => parseClassicSigner(`delegated:${k}:1`, dir), /plain keys/);
    assert.throws(() => parseClassicSigner(`ana:x`, dir), /not a signer/);
    // A mistyped address is not mistaken for a key name.
    const mistyped = `${k.slice(0, -1)}${k.endsWith("A") ? "B" : "A"}`;
    assert.throws(() => parseClassicSigner(`${mistyped}:1`, dir), /not a valid G address/);
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
});

test("flags win over the treasury file, which refuses unknown fields and secrets", async () => {
  const dir = await keysWith({});
  const d = tmp();
  try {
    const a = G();
    const b = G();
    const c = G();
    const file = join(d, "treasury.json");
    writeFileSync(
      file,
      JSON.stringify({
        key: "ops",
        signers: [`${a}:1`, { key: b, weight: 2 }],
        medium: 2,
        high: 3,
        name: "team",
      }),
    );
    const fromFile = resolveCreateClassic({ file }, dir);
    assert.deepEqual(
      fromFile.signers.map((s) => [s.key, s.weight]),
      [
        [a, 1],
        [b, 2],
      ],
    );
    assert.equal(fromFile.medium, 2);
    assert.equal(fromFile.key, "ops");
    const merged = resolveCreateClassic({ file, signer: [`${c}:1`], medium: 1, key: "other" }, dir);
    assert.deepEqual(
      merged.signers.map((s) => s.key),
      [c],
    );
    assert.equal(merged.medium, 1);
    assert.equal(merged.high, 3);
    assert.equal(merged.key, "other");
    const bad = join(d, "bad.json");
    writeFileSync(bad, JSON.stringify({ signer: [a] }));
    assert.throws(
      () => resolveCreateClassic({ file: bad }, dir),
      /"signer" is not a field.*belongs to the file of carried treasury create smart/,
    );
    const hole = join(d, "hole.json");
    writeFileSync(hole, JSON.stringify({ signers: [`${a}:1`, null] }));
    assert.throws(
      () => resolveCreateClassic({ file: hole }, dir),
      (e) => e instanceof UsageError && /Each signer in the file is a text/.test(e.message),
    );
    const seed = join(d, "seed.json");
    writeFileSync(seed, JSON.stringify({ key: Keypair.random().secret() }));
    assert.throws(() => resolveCreateClassic({ file: seed }, dir), /secret key/);
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
    rmSync(d, { recursive: true, force: true });
  }
});

test("a critical finding refuses --yes and --expect", () => {
  const critical = {
    findings: [{ code: "one-key-from-lockout", severity: "critical" as const, message: "x" }],
  };
  assert.throws(() => criticalGate(critical, { yes: true }), UsageError);
  assert.throws(() => criticalGate(critical, { expect: "ABCDEFGH" }), /critical finding/);
  criticalGate(critical, {});
  criticalGate({ findings: [] }, { yes: true, expect: "X" });
});

// ---------------------------------------------------------------- the whole command against a stand-in Horizon

function standIn(account: string, opts: { balance?: string; asked?: string[] } = {}) {
  const submitted: Transaction[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const asked = opts.asked ?? [];
  const state = {
    signers: [{ key: account, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
  };
  const record = () => ({
    accountId: () => account,
    sequenceNumber: () => "1000",
    signers: state.signers,
    thresholds: state.thresholds,
    balances: [{ asset_type: "native", balance: opts.balance ?? "100.0000000" }],
    subentry_count: 0,
    num_sponsoring: 0,
    num_sponsored: 0,
    flags: {},
    home_domain: "",
  });
  const horizon = {
    loadAccount: async (id: string) => {
      if (id === account) return record();
      throw Object.assign(new Error("not found"), { response: { status: 404 } });
    },
    feeStats: async () => ({ fee_charged: { p90: "100" } }),
    ledgers: () => {
      const q = {
        order: () => q,
        limit: () => q,
        call: async () => ({ records: [{ base_reserve_in_stroops: 5_000_000 }] }),
      };
      return q;
    },
    submitTransaction: async (tx: Transaction) => {
      submitted.push(tx);
      state.signers = [
        ...tx.operations.flatMap((o) =>
          o.type === "setOptions" && o.signer && "ed25519PublicKey" in o.signer
            ? [
                {
                  key: o.signer.ed25519PublicKey as string,
                  weight: o.signer.weight as number,
                  type: "ed25519_public_key",
                },
              ]
            : [],
        ),
        { key: account, weight: 0, type: "ed25519_public_key" },
      ];
      state.thresholds = { low_threshold: 2, med_threshold: 2, high_threshold: 2 };
      return { hash: "f".repeat(64) };
    },
  };
  const io: Io = {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    terminal: {
      ask: async (p) => {
        asked.push(p);
        return /Type (\S+) to create/.exec(p)?.[1] ?? "";
      },
    },
    stdinLine: async () => stdinKey,
  };
  let stdinKey = "";
  return {
    submitted,
    io,
    out,
    err,
    asked,
    horizon,
    setKey: (k: string) => {
      stdinKey = k;
    },
  };
}

async function runCreate(
  s: ReturnType<typeof standIn>,
  argv: string[],
  json = false,
): Promise<number> {
  const parsed = parseArgs(argv, { ...treasuryCreateClassic.options, ...GLOBAL_OPTIONS });
  const ctx = makeContext({ json }, s.io, {}, { horizon: () => s.horizon as never });
  return treasuryCreateClassic.run(parsed, ctx);
}

test("create classic: plan, typed confirmation, one signed transaction, then the check", async () => {
  const kp = Keypair.random();
  const s = standIn(kp.publicKey());
  s.setKey(kp.secret());
  const dir = tmp();
  try {
    const signers = [G(), G(), G()];
    const code = await runCreate(s, [
      "--key-stdin",
      ...signers.flatMap((k) => ["--signer", `${k}:1`]),
      "--payees-dir",
      join(dir, "payees"),
      "--name",
      "team",
    ]);
    assert.equal(code, 0);
    assert.equal(s.submitted.length, 1);
    const tx = s.submitted[0] as Transaction;
    assert.equal(tx.source, kp.publicKey());
    assert.equal(tx.operations.length, 4);
    assert.equal(tx.signatures.length, 1, "signed once, by the account's own key");
    const last = tx.operations[3];
    assert.equal(last?.type === "setOptions" && last.masterWeight, 0);
    assert.equal(last?.type === "setOptions" && last.medThreshold, 2);
    // The screen printed whole addresses and asked for the end of the account's address.
    const plan = s.err.join("");
    for (const k of signers) assert.ok(plan.includes(k));
    assert.ok(plan.includes(kp.publicKey()));
    assert.match(s.asked.join("\n"), /Type [0-9a-f]{8} to create/);
    assert.doesNotMatch(s.asked.join("\n"), new RegExp(`Type ${kp.publicKey().slice(-8)} to`));
    const out = s.out.join("");
    assert.match(out, /is now a multisig account/);
    assert.match(out, /Remembered on this machine as team/);
    assert.ok(out.includes("f".repeat(64)));
    // The treasury list on this machine now holds it, with its name.
    const list = readFileSync(join(dir, "payees", "treasuries.json"), "utf8");
    assert.match(list, /"name": "team"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("create classic: --dry-run signs and sends nothing; --yes is not accepted for a change of control", async () => {
  const kp = Keypair.random();
  const s = standIn(kp.publicKey());
  s.setKey(kp.secret());
  const args = ["--key-stdin", "--signer", G(), "--signer", G(), "--signer", G()];
  assert.equal(await runCreate(s, [...args, "--dry-run"], true), 0);
  assert.equal(s.submitted.length, 0);
  assert.equal(JSON.parse(s.out.join("")).dryRun, true);
  const screen = s.err.join("");
  assert.match(
    screen,
    /\nA proposal on a shared pool can be read by anyone who knows the treasury's address unless its signers turn on private reads \(carried treasury private on\); the pool's operator can read everything either way, and a payment is public on the chain once it is paid\. Running your own pool \(npm run pool\) is how to exclude the operator\./,
    "the first screen says who can read a proposal on a shared pool",
  );
  const s2 = standIn(kp.publicKey());
  s2.setKey(kp.secret());
  await assert.rejects(() => runCreate(s2, [...args, "--yes"]), /--yes is not accepted/);
  assert.equal(s2.submitted.length, 0);
});

test("create classic: the code is a hash of the plan, so the account's last characters and another plan's code confirm nothing", async () => {
  const kp = Keypair.random();
  const signers = ["--signer", G(), "--signer", G(), "--signer", G()];
  const dry = async (extra: string[]): Promise<string> => {
    const s = standIn(kp.publicKey());
    s.setKey(kp.secret());
    await runCreate(s, ["--key-stdin", ...signers, "--dry-run", ...extra], true);
    return (JSON.parse(s.out.join("")) as { token: string }).token;
  };
  const token = await dry(["--fee", "100"]);
  assert.match(token, /^[0-9a-f]{8}$/);
  assert.equal(await dry(["--fee", "100"]), token, "the same plan gives the same code");
  const higher = await dry(["--fee", "200"]);
  assert.notEqual(higher, token, "a different fee is a different plan");

  const attempt = async (expect: string, extra: string[]): Promise<ReturnType<typeof standIn>> => {
    const s = standIn(kp.publicKey());
    s.setKey(kp.secret());
    await runCreate(s, ["--key-stdin", ...signers, ...extra, "--expect", expect]).catch(() => 1);
    return s;
  };
  assert.equal((await attempt(kp.publicKey().slice(-8), ["--fee", "100"])).submitted.length, 0);
  assert.equal(
    (await attempt(token, ["--fee", "200"])).submitted.length,
    0,
    "the code of the cheaper plan",
  );
  assert.equal(
    (await attempt(token, ["--fee", "100"])).submitted.length,
    1,
    "its own code goes ahead",
  );
  const refused = standIn(kp.publicKey());
  refused.setKey(kp.secret());
  await assert.rejects(
    () => runCreate(refused, ["--key-stdin", ...signers, "--fee", "200", "--expect", token]),
    /does not match: this plan's code is [0-9a-f]{8}, at a fee of 200 stroops.*pin --fee N, the fee the dry run printed/,
  );
  const printed = standIn(kp.publicKey());
  printed.setKey(kp.secret());
  await runCreate(printed, ["--key-stdin", ...signers, "--dry-run", "--fee", "100"], true);
  assert.match(
    printed.err.join(""),
    /covers a fee of 100 stroops per operation: pin it with --fee 100/,
  );
  assert.equal((JSON.parse(printed.out.join("")) as { fee: string }).fee, "100");
});

test("create classic: a plan the signers cannot reach is refused before anything is signed", async () => {
  const kp = Keypair.random();
  const s = standIn(kp.publicKey());
  s.setKey(kp.secret());
  await assert.rejects(
    () => runCreate(s, ["--key-stdin", "--signer", G(), "--signer", G(), "--high", "5"]),
    /high threshold 5 is above the total weight/,
  );
  assert.equal(s.submitted.length, 0);
  // Missing signers: the error carries one complete example command.
  const s2 = standIn(kp.publicKey());
  s2.setKey(kp.secret());
  await assert.rejects(
    () => runCreate(s2, ["--key-stdin"]),
    /carried treasury create classic --key ops --signer/,
  );
});

test("create classic: a critical plan on a terminal asks for the id, and --expect is refused", async () => {
  const kp = Keypair.random();
  const s = standIn(kp.publicKey());
  s.setKey(kp.secret());
  await assert.rejects(
    () => runCreate(s, ["--key-stdin", "--signer", G(), "--expect", kp.publicKey().slice(-8)]),
    /critical/,
  );
  assert.equal(s.submitted.length, 0);
  assert.match(s.err.join(""), /CRITICAL/);
});

test("create classic: an account without the reserve is refused with the amount missing", async () => {
  const kp = Keypair.random();
  const s = standIn(kp.publicKey(), { balance: "2.0000000" });
  s.setKey(kp.secret());
  await assert.rejects(
    () => runCreate(s, ["--key-stdin", "--signer", G(), "--signer", G(), "--signer", G()]),
    /Fund it with at least/,
  );
});

test("create classic: a different --account is refused", async () => {
  const kp = Keypair.random();
  const s = standIn(kp.publicKey());
  s.setKey(kp.secret());
  await assert.rejects(
    () => runCreate(s, ["--key-stdin", "--account", G(), "--signer", G()]),
    /not the address of the key/,
  );
});

test("create classic is refused on mainnet", async () => {
  const kp = Keypair.random();
  const s = standIn(kp.publicKey());
  s.setKey(kp.secret());
  const parsed = parseArgs(["--key-stdin", "--signer", G(), "--network", "mainnet"], {
    ...treasuryCreateClassic.options,
    ...GLOBAL_OPTIONS,
  });
  const ctx = makeContext(
    { network: "mainnet" },
    s.io,
    {},
    {
      horizon: () => s.horizon as never,
    },
  );
  await assert.rejects(() => treasuryCreateClassic.run(parsed, ctx), /testnet|mainnet/i);
  assert.equal(s.submitted.length, 0);
});

test("carryover prints the report from the account record, read only", async () => {
  const account = G();
  const out: string[] = [];
  const io: Io = {
    out: (t) => void out.push(t),
    err: () => undefined,
    terminal: undefined,
    stdinLine: async () => "",
  };
  const list = (n: number) => ({
    limit: () => ({ call: async () => ({ records: Array.from({ length: n }, () => ({})) }) }),
  });
  const horizon = {
    loadAccount: async () => ({
      accountId: () => account,
      sequenceNumber: () => "1",
      signers: [
        { key: G(), weight: 1, type: "ed25519_public_key" },
        { key: G(), weight: 1, type: "ed25519_public_key" },
        { key: account, weight: 0, type: "ed25519_public_key" },
      ],
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
      balances: [{ asset_type: "native", balance: "5.0" }],
      data_attr: { k: "v" },
      home_domain: "example.org",
    }),
    offers: () => ({ forAccount: () => list(2) }),
    claimableBalances: () => ({ claimant: () => list(1) }),
    transactions: () => ({ forAccount: () => list(7) }),
  };
  const ctx = makeContext({ network: "mainnet" }, io, {}, { horizon: () => horizon as never });
  const code = await treasuryCarryover.run({ positionals: [account], options: {} }, ctx);
  assert.equal(code, 0);
  const text = out.join("");
  assert.match(text, /Nothing moves: the old account stays as the member container/);
  assert.match(text, /7 transactions/);
  assert.match(text, /2 open offers/);
  assert.match(text, /1 data entry/);
  assert.match(text, /example\.org/);
  assert.match(text, /medium threshold \(2\) applies/);
  await assert.rejects(
    () => treasuryCarryover.run({ positionals: ["nope"], options: {} }, ctx),
    UsageError,
  );
});
