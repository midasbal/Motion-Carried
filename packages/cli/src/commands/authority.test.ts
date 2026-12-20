import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  buildAuthorityMap,
  TESTNET_CONTRACTS as C,
  drillLoss,
  ed25519Signer,
  type PolicyView,
  type RuleView,
  type SignerRef,
  signerId,
} from "@motion-carried/core";
import { type Horizon, Keypair, StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { MINIMUM_COST, saveKey } from "../keystore.js";
import { run as dispatch } from "../main.js";
import { authority } from "./authority.js";
import type { Command } from "./command.js";
import { drill, recoveryCommands } from "./drill.js";

const NOW = 1_800_000_000;
const treasury = Keypair.random();
const alice = Keypair.random();
const bob = Keypair.random();
const carol = Keypair.random();
const stranger = Keypair.random();
const keysDir = mkdtempSync(join(tmpdir(), "carried-authority-"));
after(() => rmSync(keysDir, { recursive: true, force: true }));
await saveKey(keysDir, "alice", alice, "a passphrase long enough", NOW, { cost: MINIMUM_COST });

/** A 2 of 3 classic treasury: its own key off, three keys at weight 1, payments and signers need 2. */
function horizonOf(
  signers: readonly Keypair[],
  t: readonly [number, number, number] = [2, 2, 2],
): Horizon.Server {
  return {
    loadAccount: async () => ({
      accountId: () => treasury.publicKey(),
      sequenceNumber: () => "100",
      signers: [
        { key: treasury.publicKey(), weight: 0, type: "ed25519_public_key" },
        ...signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      ],
      thresholds: { low_threshold: t[0], med_threshold: t[1], high_threshold: t[2] },
      flags: {},
      balances: [
        { asset_type: "native", balance: "500.0000000", selling_liabilities: "0.0000000" },
      ],
      subentry_count: signers.length,
      num_sponsoring: 0,
      num_sponsored: 0,
    }),
  } as unknown as Horizon.Server;
}

function rig(
  signers: readonly Keypair[] = [alice, bob, carol],
  global: { json?: boolean; network?: string } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    terminal: undefined,
    stdinLine: async () => {
      throw new Error("no input");
    },
  };
  const ctx = makeContext(
    { pool: "http://pool.invalid", ...global },
    io,
    {},
    { now: () => NOW, horizon: () => horizonOf(signers) },
  );
  return {
    out,
    go: (c: Command, positionals: string[], options: Record<string, unknown> = {}) =>
      c.run({ positionals, options: { "keys-dir": keysDir, ...options } } as never, ctx),
    text: () => out.join(""),
    // biome-ignore lint/suspicious/noExplicitAny: the parsed answer of the command under test
    json: (): Record<string, any> => JSON.parse(out.join("")),
  };
}

const account = treasury.publicKey();

test("authority prints the thresholds, the groups, the single keys and the honest limits for a classic 2 of 3", async () => {
  const r = rig();
  assert.equal(await r.go(authority, [account]), 0);
  const t = r.text();
  assert.match(t, /Authority map of the classic treasury G/);
  assert.match(t, /key \d {2}alice G[A-Z0-9]{55}/, "a key of the keystore is named");
  assert.match(t, /medium threshold 2: a total weight of 2 is needed for/);
  assert.match(t, /payments and path payments/);
  assert.match(t, /Smallest groups: key \d \+ key \d; key \d \+ key \d; key \d \+ key \d\n/);
  assert.match(t, /Can do something alone: no key/);
  assert.match(t, /Loss alone stops something: no key/);
  assert.match(t, /not who holds which key|cannot know who holds which key/);
  assert.match(
    t,
    /How that account itself approves or recovers is not inspected|delegated signer/i,
  );
});

test("authority --json carries the map with the network", async () => {
  const r = rig([alice, bob, carol], { json: true });
  assert.equal(await r.go(authority, [account]), 0);
  const j = r.json();
  assert.equal(j.network, "testnet");
  assert.equal(j.kind, "classic");
  const payments = j.capabilities.find((c: { id: string }) => c.id === "payments");
  assert.equal(payments.fewest, 2);
  assert.deepEqual(payments.aloneKeys, []);
  assert.deepEqual(j.lossStops, []);
});

test("drill names the lost key by keystore name or by address and drafts the removal as a dry run", async () => {
  for (const named of ["alice", alice.publicKey()]) {
    const r = rig([alice, bob, carol], { json: true });
    assert.equal(await r.go(drill, [account], { lose: [named] }), 0);
    const j = r.json();
    assert.equal(j.recovery.possible, true);
    assert.equal(j.draft.status, "ready");
    assert.deepEqual(j.draft.classic.removeSigners, [alice.publicKey()]);
    assert.deepEqual(j.commands, [
      `carried govern classic ${account} --remove-signer ${alice.publicKey()} --key NAME`,
    ]);
  }
});

test("drill text shows the planner's critical finding, the command and that nothing was posted", async () => {
  const r = rig();
  assert.equal(await r.go(drill, [account], { lose: ["alice"] }), 0);
  const t = r.text();
  assert.match(t, /Lost: alice G/);
  assert.match(t, /The remaining signers can still change the signers or the thresholds/);
  assert.match(t, /CRITICAL/);
  assert.match(t, /To carry it out for real, as the remaining signers \(replace NAME/);
  assert.match(t, /carried govern classic G[A-Z0-9]{55} --remove-signer G/);
  assert.match(t, /--yes and --expect are refused/);
  assert.match(t, /This drill posted nothing and signed nothing\./);
});

test("a replacement key keeps the number of signers, so the change is not critical", async () => {
  const r = rig([alice, bob, carol], { json: true });
  await r.go(drill, [account], { lose: ["alice"], replace: [`${stranger.publicKey()}:1`] });
  const j = r.json();
  assert.equal(j.draft.critical, false);
  assert.match(j.commands[0], new RegExp(`--add-signer ${stranger.publicKey()}:1 --key NAME$`));
});

test("losing two of three says plainly that the treasury cannot be changed again, with no draft", async () => {
  const r = rig();
  assert.equal(await r.go(drill, [account], { lose: ["alice", bob.publicKey()] }), 0);
  const t = r.text();
  assert.match(t, /The treasury cannot be changed again\./);
  assert.doesNotMatch(t, /To carry it out for real/);
  const j = rig([alice, bob, carol], { json: true });
  await j.go(drill, [account], { lose: ["alice", bob.publicKey()] });
  assert.equal(j.json().recovery.possible, false);
  assert.equal(j.json().draft, undefined);
  assert.deepEqual(j.json().commands, []);
});

test("--each drills every key in turn", async () => {
  const r = rig();
  assert.equal(await r.go(drill, [account], { each: true }), 0);
  const t = r.text();
  assert.equal((t.match(/: nothing stops; the rest can repair it/g) ?? []).length, 3);
  assert.match(t, /Keys whose loss alone stops something: none/);
  const j = rig([alice, bob, carol], { json: true });
  await j.go(drill, [account], { each: true });
  assert.equal(j.json().rows.length, 4, "the account's own key is a row of the data");
});

test("a key name that matches nothing is a usage error naming the keystore's keys; an address that is no signer says so", async () => {
  await assert.rejects(
    rig().go(drill, [account], { lose: ["alicce"] }),
    (e: Error) =>
      e instanceof UsageError &&
      /"alicce" is not a key in your keystore.*\(alice\)/.test(e.message),
  );
  await assert.rejects(
    rig().go(drill, [account], { lose: [stranger.publicKey()] }),
    (e: Error) =>
      e instanceof UsageError && /is not a signer of this treasury\. Its signers:/.test(e.message),
  );
});

test("drill needs a lost key or --each, and not both", async () => {
  await assert.rejects(rig().go(drill, [account]), /--lose KEY.*--each/);
  await assert.rejects(rig().go(drill, [account], { each: true, lose: ["alice"] }), UsageError);
});

test("both commands are listed in help, and refuse --offline before reading anything", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    terminal: undefined,
    stdinLine: async () => "",
  };
  assert.equal(await dispatch(["help"], io), 0);
  assert.match(out.join(""), /authority {2,}Who can do what on a treasury/);
  assert.match(out.join(""), /drill {2,}If these keys were lost/);
  for (const name of ["authority", "drill"]) {
    const e: string[] = [];
    const code = await dispatch([name, account, "--offline"], {
      ...io,
      err: (t) => void e.push(t),
    });
    assert.equal(code, 2);
    assert.match(e.join(""), /needs the network/);
  }
});

// ------------------------------------------------------------------ a smart treasury

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const pub = (n: number): Uint8Array =>
  Keypair.fromRawEd25519Seed(Buffer.from(raw(100 + n))).rawPublicKey();
const person = (n: number): SignerRef => ed25519Signer(C.ed25519Verifier, pub(n));
const threshold = (n: number): PolicyView => ({
  address: C.thresholdPolicy,
  kind: "threshold",
  threshold: n,
  policyId: 0,
});
const rule = (
  id: number,
  name: string,
  scope: RuleView["scope"],
  who: SignerRef[],
  n: number,
): RuleView => ({
  id,
  name,
  scope,
  validUntil: null,
  signers: who,
  signerIds: who.map((_, i) => i),
  policies: [threshold(n)],
});
const governance = (who: SignerRef[], n: number): RuleView =>
  rule(1, "governance", { kind: "call", contract: ACCOUNT }, who, n);
const payout = (who: SignerRef[], n: number): RuleView =>
  rule(2, "payout XLM", { kind: "call", contract: C.nativeAsset }, who, n);

function smartDrill(
  rules: RuleView[],
  lost: number[],
  options = {},
): { commands: string[]; note?: string | undefined } {
  const input = {
    kind: "smart" as const,
    account: ACCOUNT,
    state: { ledger: 5_000_000, wasmHash: C.accountWasmHash, rules },
  };
  const d = drillLoss(
    input,
    lost.map((n) => signerId(person(n))),
    options,
  );
  return recoveryCommands("testnet", ACCOUNT, d.draft, buildAuthorityMap(input), (id) =>
    rules.filter((r) => r.signers.some((s) => signerId(s) === id)).map((r) => r.id),
  );
}

const address = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.from(pub(n)));

test("a smart recovery is one govern remove-signer line with the signer named as govern reads it", () => {
  const team = [person(1), person(2), person(3)];
  const how = smartDrill([governance(team, 2), payout(team, 2)], [1]);
  assert.deepEqual(how.commands, [
    `carried govern remove-signer ${ACCOUNT} --signer ed25519:${address(1)} --via 1 --key NAME`,
  ]);
});

test("a rule the draft leaves alone is kept out of the line with --rule, and a lowered threshold goes with its rule", () => {
  const team = [person(1), person(2), person(3)];
  const stuck = [
    governance(team, 2),
    payout(team, 3),
    rule(3, "audit", { kind: "call", contract: StrKey.encodeContract(raw(5)) }, team, 3),
  ];
  const how = smartDrill(stuck, [1], { allowLowering: true });
  assert.equal(how.commands.length, 1);
  assert.match(how.commands[0] as string, /--threshold 2=2 --threshold 3=2 --via 1 --key NAME$/);
  const partial = smartDrill([governance(team, 2), payout(team, 3)], [1]);
  assert.match(partial.commands[0] as string, /--rule 1 --via 1/);
});

test("on mainnet the drill gives a plan and no command, and a draft that is not ready gives none", () => {
  const team = [person(1), person(2), person(3)];
  const input = {
    kind: "smart" as const,
    account: ACCOUNT,
    state: { ledger: 5_000_000, wasmHash: C.accountWasmHash, rules: [governance(team, 2)] },
  };
  const d = drillLoss(input, [signerId(person(1))]);
  const none = recoveryCommands("mainnet", ACCOUNT, d.draft, buildAuthorityMap(input), () => []);
  assert.deepEqual(none.commands, []);
  assert.match(none.note ?? "", /test network only/);
  assert.deepEqual(
    recoveryCommands("testnet", ACCOUNT, undefined, buildAuthorityMap(input), () => []).commands,
    [],
  );
});
