import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildCreatePlan,
  recoveryText,
  SetupFailed,
  TESTNET_CONTRACTS,
  unknownDeploymentText,
} from "@motion-carried/core";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { parseArgs } from "./args.js";
import { treasuryCreateSmart } from "./commands/create.js";
import { makeContext } from "./context.js";
import {
  CREATE_EXAMPLE,
  CREATE_OPTIONS,
  missingInputs,
  parseCreateFile,
  parsePeriod,
  type RawCreate,
  rawCreateOf,
} from "./create-input.js";
import type { Io } from "./io.js";
import { MINIMUM_COST, saveKey } from "./keystore.js";
import { run } from "./main.js";

const PASS = "correct horse battery staple";

function fakeIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => {
        throw new Error("Standard input has no more lines");
      },
    },
  };
}

const parse = (argv: string[]) =>
  rawCreateOf(parseArgs(argv, { ...CREATE_OPTIONS, ...treasuryCreateSmart.options }));

async function workspace<T>(fn: (dir: string, keys: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "carried-create-"));
  try {
    return await fn(dir, join(dir, "keys"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Any attempt to use the network fails the test: planning refusals must come before it. */
function noNetwork(t: { mock: { method: (o: object, n: string, f: () => never) => void } }): void {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("the network was used");
  });
}

async function keystore(keys: string, names: string[]): Promise<void> {
  for (const n of names)
    await saveKey(keys, n, Keypair.random(), PASS, 1000, { cost: MINIMUM_COST });
}

test("a missing input is named and the error ends with one complete example command", async () => {
  const a = fakeIo();
  assert.equal(await run(["treasury", "create", "smart"], a.io), 2);
  const text = a.err.join("");
  assert.match(text, /at least one signer/);
  assert.match(text, /--key NAME/);
  assert.match(text, /--limit AMOUNT/);
  assert.ok(text.includes(CREATE_EXAMPLE));
  // --json answers with one object a script can read
  const b = fakeIo();
  assert.equal(await run(["treasury", "create", "smart", "--json"], b.io), 2);
  assert.match(JSON.parse(b.out.join("")).error.message, /complete example/);
});

test("mainnet is refused before anything else", async () => {
  const a = fakeIo();
  assert.equal(
    await run(["treasury", "create", "smart", "--network", "mainnet", "--signer", "alice"], a.io),
    1,
  );
  assert.match(a.err.join(""), /testnet|mainnet/i);
});

test("flags and a file carry the same fields; flags win; the file's list is replaced, not merged", async () => {
  await workspace(async (dir) => {
    const file = join(dir, "treasury.json");
    writeFileSync(
      file,
      JSON.stringify({
        name: "from file",
        signer: ["alice", "bob"],
        "governance-threshold": 2,
        limit: "500",
        period: "week",
        key: "deployer",
      }),
    );
    const fromFile = parse(["--file", file]);
    assert.equal(fromFile.name, "from file");
    assert.deepEqual(fromFile.signers, ["alice", "bob"]);
    assert.equal(fromFile.governanceThreshold, 2);
    assert.deepEqual(fromFile.tokens, [{ limit: "500", period: "week" }]);
    assert.equal(fromFile.key, "deployer");
    assert.deepEqual(missingInputs(fromFile), []);

    const flags = parse([
      "--file",
      file,
      "--signer",
      "carol",
      "--name",
      "mine",
      "--limit",
      "9",
      "--key",
      "ops",
    ]);
    assert.equal(flags.name, "mine");
    assert.deepEqual(flags.signers, ["carol"]);
    assert.equal(flags.key, "ops");
    // a flag token completes the file's single token
    assert.deepEqual(flags.tokens, [{ limit: "9", period: "week" }]);
  });
});

test("a file with a list of tokens, unknown fields, bad types or a secret key is refused", () => {
  const r = parseCreateFile(
    JSON.stringify({
      signer: "alice",
      tokens: [
        { token: TESTNET_CONTRACTS.nativeAsset, label: "XLM", limit: "10" },
        { token: StrKey.encodeContract(Buffer.alloc(32, 7)), label: "USDC", "no-limit": true },
      ],
    }),
  );
  assert.equal(r.tokens?.length, 2);
  assert.equal(r.tokens?.[1]?.noLimit, true);
  assert.deepEqual(r.signers, ["alice"]);
  const refuses = (content: string, re: RegExp): void =>
    assert.throws(
      () => parseCreateFile(content),
      (e) => re.test((e as Error).message),
    );
  refuses("{ not json", /not valid JSON/);
  refuses("[1]", /one JSON object/);
  refuses(JSON.stringify({ signers: ["a"] }), /unknown field "signers".*create classic.*"signer"/);
  refuses(JSON.stringify({ tokens: [{ limit: "1", color: "red" }] }), /unknown field "color"/);
  refuses(JSON.stringify({ signer: 3 }), /must be a text or a list/);
  refuses(JSON.stringify({ "governance-threshold": "2" }), /must be a number/);
  refuses(JSON.stringify({ tokens: [{ limit: "1" }], limit: "2" }), /either "tokens"/);
  refuses(JSON.stringify({ key: Keypair.random().secret() }), /secret key/);
});

test("a token flag does not silently replace a list of tokens in the file, and a huge file is refused", async () => {
  await workspace(async (dir) => {
    const file = join(dir, "t.json");
    writeFileSync(
      file,
      JSON.stringify({
        signer: "alice",
        tokens: [
          { token: TESTNET_CONTRACTS.nativeAsset, label: "XLM", limit: "10" },
          { token: StrKey.encodeContract(Buffer.alloc(32, 7)), label: "USDC", limit: "5" },
        ],
      }),
    );
    assert.throws(() => parse(["--file", file, "--limit", "9"]), /lists 2 tokens and a token flag/);
    assert.equal(parse(["--file", file]).tokens.length, 2);
    const big = join(dir, "big.json");
    writeFileSync(big, `{"name": "${"x".repeat(70 * 1024)}"}`);
    assert.throws(() => parse(["--file", big]), /too large/);
  });
});

test("what is missing: signers, the paying key, and a limit unless --no-limit", () => {
  const empty: RawCreate = {
    signers: [],
    classic: [],
    memberKeys: [],
    tokens: [],
    batch: false,
    noExtend: false,
  };
  assert.equal(missingInputs(empty).length, 3);
  assert.equal(
    missingInputs({ ...empty, signers: ["a"], key: "k", tokens: [{ noLimit: true }] }).length,
    0,
  );
  assert.equal(
    missingInputs({ ...empty, classic: ["G"], key: "k", tokens: [{ limit: "1" }] }).length,
    0,
  );
  // a key given on stdin satisfies --key
  assert.equal(
    missingInputs({ ...empty, signers: ["a"], tokens: [{ limit: "1" }] }, true).length,
    0,
  );
  assert.equal(
    missingInputs({ ...empty, signers: ["a"], key: "k", tokens: [{ limit: "1" }, {}] }).length,
    1,
  );
});

test("periods: day, week, a number of ledgers, and nothing else", () => {
  assert.equal(parsePeriod(undefined), 17_280);
  assert.equal(parsePeriod("day"), 17_280);
  assert.equal(parsePeriod("week"), 120_960);
  assert.equal(parsePeriod("500"), 500);
  for (const bad of ["0", "-1", "1.5", "month", "99999999999"]) {
    assert.throws(() => parsePeriod(bad), /is not a period/);
  }
});

test("planning refusals come before the network: unknown key, threshold above signers, bad limit", async (t) => {
  noNetwork(t);
  await workspace(async (_dir, keys) => {
    await keystore(keys, ["alice", "bob", "deployer"]);
    const base = ["treasury", "create", "smart", "--keys-dir", keys, "--key", "deployer"];
    const a = fakeIo();
    assert.equal(await run([...base, "--signer", "nobody", "--limit", "10"], a.io), 2);
    assert.match(a.err.join(""), /no key named "nobody"/);

    const b = fakeIo();
    assert.equal(
      await run(
        [
          ...base,
          "--signer",
          "alice",
          "--signer",
          "bob",
          "--payout-threshold",
          "3",
          "--limit",
          "10",
        ],
        b.io,
      ),
      2,
    );
    assert.match(b.err.join(""), /payout threshold is 3 but there are 2 signers/);

    const c = fakeIo();
    assert.equal(await run([...base, "--signer", "alice", "--limit", "abc"], c.io), 2);
    assert.match(c.err.join(""), /is not an amount/);

    const d = fakeIo();
    assert.equal(await run([...base, "--signer", "alice", "--limit", "5", "--no-limit"], d.io), 2);
    assert.match(d.err.join(""), /either --limit or --no-limit/);

    const e = fakeIo();
    assert.equal(
      await run([...base, "--signer", "alice", "--signer", "alice", "--limit", "5"], e.io),
      2,
    );
    assert.match(e.err.join(""), /listed twice/);

    const f = fakeIo();
    assert.equal(
      await run([...base, "--signer", "alice", "--limit", "5", "--batch-contract", "GNOPE"], f.io),
      2,
    );
    assert.match(f.err.join(""), /not a contract address/);

    const g = fakeIo();
    assert.equal(
      await run([...base, "--signer", "alice", "--limit", "5", "--period", "month"], g.io),
      2,
    );
    assert.match(g.err.join(""), /is not a period/);

    const h = fakeIo();
    assert.equal(
      await run(
        [
          ...base,
          "--signer",
          "alice",
          "--limit",
          "5",
          "--token",
          StrKey.encodeContract(Buffer.alloc(32, 3)),
        ],
        h.io,
      ),
      2,
    );
    assert.match(h.err.join(""), /Give --token-label/);

    const i = fakeIo();
    assert.equal(
      await run([...base, "--signer", "alice", "--limit", "5", "--signer-classic", "CABC"], i.io),
      2,
    );
    assert.match(i.err.join(""), /not a G address/);
  });
});

test("a secret key is never taken from the command line or a file", async () => {
  const a = fakeIo();
  assert.equal(
    await run(["treasury", "create", "smart", "--signer", Keypair.random().secret()], a.io),
    2,
  );
  assert.match(a.err.join(""), /secret key/);
});

test("recovery text names the account, rule 0, and the exact commands", () => {
  const signers = [1, 2, 3].map((n) => ({
    ref: {
      kind: "external" as const,
      verifier: TESTNET_CONTRACTS.ed25519Verifier,
      keyData: Buffer.alloc(32, n),
    },
    label: `k${n}`,
    address: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n)),
    keyName: `k${n}`,
  }));
  const input = {
    network: "testnet",
    signers,
    governanceThreshold: 2,
    tokens: [{ contract: TESTNET_CONTRACTS.nativeAsset, label: "XLM", decimals: 7, limit: 10n }],
    deployer: { address: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9)) },
  };
  const account = StrKey.encodeContract(Buffer.alloc(32, 5));
  const full = buildCreatePlanOf(input);
  const failed = new SetupFailed(
    account,
    [{ id: "deploy", step: "deploy account with bootstrap rule 0" }],
    false,
    new Error("boom"),
  );
  const text = recoveryText(full, failed, {
    creationTx: "ab12",
    registered: false,
    batchContract: StrKey.encodeContract(Buffer.alloc(32, 6)),
  });
  assert.ok(text.includes(account));
  assert.match(text, /Rule 0 \(the bootstrap rule\) is still in place/);
  assert.ok(text.includes(`carried govern remove-rule ${account} --rule 0 --key NAME`));
  assert.ok(text.includes(`carried treasury register ${account} --creation-tx ab12`));
  assert.match(text, /--batch-contract C/);
  assert.match(text, /boom/);
  const removed = recoveryText(full, new SetupFailed(account, [], true, new Error("late")), {
    registered: true,
  });
  assert.match(removed, /was removed/);
  assert.doesNotMatch(removed, /remove-rule/);
  const handover = buildCreatePlanOf({
    ...input,
    signers: signers.map((s) => ({ ...s, keyName: undefined })),
  });
  assert.equal(handover.mode, "handover");
  assert.match(recoveryText(handover, failed, { registered: true }), /NOT SAFE TO FUND/);
});

function buildCreatePlanOf(input: Parameters<typeof buildCreatePlan>[0]) {
  return buildCreatePlan(input);
}

test("the rent horizon is a flag or a file field, and --no-extend turns the last step off", async () => {
  assert.equal(parse(["--signer", "a"]).extendDays, undefined);
  assert.equal(parse(["--signer", "a"]).noExtend, false);
  assert.equal(parse(["--days", "30"]).extendDays, 30);
  assert.equal(parse(["--no-extend"]).noExtend, true);
  await workspace(async (dir) => {
    const file = join(dir, "treasury.json");
    writeFileSync(
      file,
      JSON.stringify({ days: 45, "no-extend": false, signer: ["a"], limit: "1" }),
    );
    assert.equal(parse(["--file", file]).extendDays, 45);
    assert.equal(parse(["--file", file, "--days", "10"]).extendDays, 10, "a flag wins");
    writeFileSync(file, JSON.stringify({ "no-extend": true, signer: ["a"], limit: "1" }));
    assert.equal(parse(["--file", file]).noExtend, true);
  });
});

test("a horizon past what the network allows is refused with the maximum named, before anything is made", async () => {
  await workspace(async (_dir, keys) => {
    await keystore(keys, ["alice", "bob", "deployer"]);
    const settings = {
      key: {},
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
    };
    const server = {
      getLedgerEntries: async () => ({ latestLedger: 1, entries: [settings] }),
    } as never;
    const a = fakeIo();
    const ctx = makeContext({}, a.io, {}, { rpc: () => server });
    const args = parseArgs(
      [
        "--keys-dir",
        keys,
        "--key",
        "deployer",
        "--signer",
        "alice",
        "--signer",
        "bob",
        "--limit",
        "10",
        "--days",
        "400",
      ],
      { ...CREATE_OPTIONS, ...treasuryCreateSmart.options },
    );
    await assert.rejects(treasuryCreateSmart.run(args, ctx), /179 days.*Nothing was created\./s);
  });
});

test("a deployment that was not confirmed names the hash and the address, and how to go on without a second treasury", async () => {
  const { DeploymentUnknown, TransactionUnknown } = await import("@motion-carried/core");
  const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
  const unknown = new DeploymentUnknown(new TransactionUnknown("feedface", 80, 120), contract);
  const treasury = unknownDeploymentText(unknown, "treasury");
  assert.match(treasury, /feedface/);
  assert.ok(treasury.includes(`the treasury is at ${contract}`));
  assert.match(treasury, /run the same command again/);
  assert.match(treasury, /no second treasury is made/);
  assert.ok(treasury.includes(`carried check ${contract}`));
  const batch = unknownDeploymentText(unknown, "batch");
  assert.ok(batch.includes(`--batch-contract ${contract}`));
});
