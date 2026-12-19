import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  address,
  TESTNET_CONTRACTS as C,
  createHorizon,
  draftTransferPayout,
  i128,
  loadClassicAccount,
  mergeClassicSignatures,
  PoolClient,
  prepareExecution,
  readSmartState,
  signClassic,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { carried, carriedRefused, type Json, type Run } from "./carried-driver.js";
import { decodeEvidence, shownDecode, THRESHOLD_REFUSED } from "./checks.js";
import { beginSet } from "./claims.js";
import { startPool, stopPools } from "./localpool.js";
import { Lane, recordLanes } from "./story-lanes.js";
import {
  ed25519Approver,
  explorer,
  funded,
  mode,
  network,
  ScriptEnded,
  Skip,
  sendNative,
  server,
  submitClassic,
  XLM,
} from "./support.js";

/**
 * The story: ONE treasury used from start to finish, through the real `carried` program in
 * separate processes, on the test network. `npm run demo -- --only story`.
 *
 * Smart lane: create the treasury (`carried treasury create smart`), try to break it (three
 * refusals, all by simulation, nothing deployed), pay out of it (propose, two approvals, execute),
 * let the pool lie about that proposal, then prove its books and verify its audit pack.
 * Classic lane, at the same time: a classic 2 of 3 treasury where the network refuses one
 * signature and two signatures pay through a fee-bump. Then two read-only mainnet claims
 * (mainnet.01 and mainnet.02, the set `mainnet`).
 *
 * The lanes only collect their results; they are recorded afterwards in a fixed order
 * (story-lanes.ts), so a claim's id never depends on which lane was quicker.
 *
 * Not done through `carried`, because it has no command for it: the one faucet request (made by
 * the demo), the payees' accounts, sending XLM to the new treasury's address, and the dust
 * transfer. They use the one funded key held in this process. Simulations use the library.
 */
if (!mode.demo) throw new Error("The story runs inside the demo: npm run demo -- --only story");

const repo = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "carried-story-"));
const keys = join(scratch, "keys");
const PASS = "story passphrase";
const horizon = createHorizon(network);
const TOTAL_STARTED = Date.now();

// The one funded account of the run: it signs for the smart treasury, pays the fees of every
// execute, and creates the payees, the classic account and the smart treasury's money.
const alice = await funded("small");
const people: Record<string, Keypair> = {
  alice,
  bob: Keypair.random(),
  carol: Keypair.random(),
  c1: Keypair.random(),
  c2: Keypair.random(),
  ops: Keypair.random(),
};
const payees = [Keypair.random(), Keypair.random(), Keypair.random()] as [
  Keypair,
  Keypair,
  Keypair,
];
const plainSigner = Keypair.random().publicKey();

const shared = new Lane("setup");
const smart = new Lane("smart");
const classic = new Lane("classic");

const pool = await startPool(scratch);
const where = ["--pool", pool.url];
const client = new PoolClient({ baseUrl: pool.url, chain: false });
/** Each lane has its own payee book and sent-record directory: two lanes never write the same file. */
const envOf = (lane: string): NodeJS.ProcessEnv => ({
  CARRIED_STATE_DIR: join(scratch, lane, "state"),
  CARRIED_PAYEES_DIR: join(scratch, lane, "payees"),
});
const as = (name: string): { args: string[]; stdin: string[] } => ({
  args: ["--key", name, "--passphrase-stdin", "--keys-dir", keys],
  stdin: [PASS],
});
const text = (r: Run): string => `${r.stderr}\n${r.stdout}`;

/** Run `carried` with --json and give the whole run, or throw the command's own refusal. */
async function ok(
  lane: string,
  args: readonly string[],
  stdin: readonly string[] = [],
): Promise<Run> {
  const r = await carried([...args, "--json"], { stdin, env: envOf(lane) });
  if (r.code !== 0) {
    const e = r.json.error as { code: string; message: string } | undefined;
    throw new Error(
      e ? `${e.code}: ${e.message}` : `carried ${args[0]} exited ${r.code}: ${text(r).slice(-300)}`,
    );
  }
  return r;
}

async function onChain(hash: string): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    const r = await server.getTransaction(hash);
    if (r.status === "SUCCESS") return true;
    if (r.status === "FAILED") return false;
    await new Promise((res) => setTimeout(res, 1500));
  }
  return false;
}
async function allOnChain(hashes: readonly string[]): Promise<void> {
  if (hashes.length === 0) throw new Error("no transaction hash was printed");
  for (const h of hashes)
    if (!(await onChain(h))) throw new Error(`${h} is not successful on chain`);
}
const txsOf = (j: Json): string[] =>
  ((j.chunks ?? []) as { txHash?: string }[]).map((c) => c.txHash ?? "").filter((h) => h !== "");
const links = (hashes: readonly string[]): string => hashes.map(explorer).join(" ");
const short = (id: string): string => id.slice(0, 12);
const need = <T>(value: T | undefined | "", what: string): T => {
  if (value === undefined || value === "")
    throw new Error(`${what} was not made, so this could not run`);
  return value as T;
};
const nativeBalance = async (id: string): Promise<bigint> => {
  const native = (await horizon.loadAccount(id)).balances.find((b) => b.asset_type === "native");
  return BigInt((native?.balance ?? "0").replace(".", ""));
};
/** What a person sees on the terminal: the decode a command printed before it signed. */
const onScreen = (lane: string, lines: readonly string[]): void => {
  for (const l of lines) if (l.trim()) console.log(`          [${lane}] | ${l}`);
};

// ------------------------------------------------------------------ setup, shared

const ready = await shared.setup(
  "keystore keys, payee accounts and the classic account, all made from the run's one funded key",
  async () => {
    for (const [name, kp] of Object.entries(people)) {
      const r = await carried(
        ["key", "import", name, "--key-stdin", "--passphrase-stdin", "--keys-dir", keys, "--json"],
        { stdin: [kp.secret(), PASS] },
      );
      if (r.code !== 0 || r.json.publicKey !== kp.publicKey())
        throw new Error(`key import ${name}: ${text(r).slice(-200)}`);
    }
    const info = await loadClassicAccount(horizon, alice.publicKey());
    const b = new TransactionBuilder(new Account(alice.publicKey(), info.sequence), {
      fee: "10000",
      networkPassphrase: network.passphrase,
    });
    for (const p of payees)
      b.addOperation(Operation.createAccount({ destination: p.publicKey(), startingBalance: "2" }));
    b.addOperation(
      Operation.createAccount({
        destination: people.ops?.publicKey() as string,
        startingBalance: "8",
      }),
    );
    const tx = b.setTimeout(120).build();
    tx.sign(alice);
    const made = await submitClassic(horizon, tx);
    return `${Object.keys(people).length} keys in the keystore, 3 payees and the classic account ${explorer(made.hash)}`;
  },
);

// ------------------------------------------------------------------ the smart lane

const rustBuilt = existsSync(join(repo, "contracts", "target", "release", "digest-check"));
let T = "";
let payoutRule = 0;
let proposalId = "";
let payoutTxs: string[] = [];
let statement: Json | undefined;
let packFile = "";

const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const signers = ["alice", "bob", "carol"].map((n) => people[n] as Keypair);

/** Simulate a one-line payout of 1 XLM under a rule, signed by the first `count` signers: nothing is sent. */
async function simulate(ruleId: number, count: number): Promise<unknown> {
  const { proposal } = await draftTransferPayout(server, network, {
    account: need(T, "the treasury"),
    token: C.nativeAsset,
    line: { to: (payees[0] as Keypair).publicKey(), amount: XLM },
    payoutRuleId: ruleId,
    sourceAccount: alice.publicKey(),
  });
  const approvals = await ed25519Approver(signers, C.ed25519Verifier, count)(roundTrip(proposal));
  return prepareExecution(server, proposal, approvals, { payer: alice.publicKey() });
}

// Tamper proxy: a pool that lies, between the signer's process and the real pool.
let lie = "off";
const outsider = Keypair.random();
const proxy: Server = createServer((req, res) => {
  const body: Buffer[] = [];
  req.on("data", (d: Buffer) => body.push(d));
  req.on("end", async () => {
    const target = await fetch(`${pool.url}${req.url}`, {
      method: req.method ?? "GET",
      headers: { accept: "application/json" },
      ...(req.method === "POST" ? { body: Buffer.concat(body) } : {}),
    });
    let out = await target.text();
    if (
      lie !== "off" &&
      req.method === "GET" &&
      /^\/v1\/proposals\/[0-9a-f]{64}$/.test(req.url ?? "")
    ) {
      const j = JSON.parse(out);
      const call = j.proposal.chunks[0].signable.call;
      if (lie === "amount") call.args[2] = i128(999n * XLM).toXDR("base64");
      if (lie === "recipient") call.args[1] = address(outsider.publicKey()).toXDR("base64");
      if (lie === "digest") j.proposal.chunks[0].signable.digest = "11".repeat(32);
      out = JSON.stringify(j);
    }
    res.writeHead(target.status, { "content-type": "application/json" });
    res.end(out);
  });
});
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

async function tampered(what: string, forge: string, pattern: RegExp): Promise<void> {
  await smart.refusal(
    `a pool that serves ${what} of this payout is refused by the signer's client`,
    async () => {
      lie = forge;
      try {
        const r = await carriedRefused(
          ["inspect", need(proposalId, "the payout"), "--pool", proxyUrl],
          {
            env: envOf("smart"),
          },
        );
        throw new Error(`${r.code}: ${r.message}`);
      } finally {
        lie = "off";
      }
    },
    pattern,
    // A read through the proxy: nothing is sent, so a dropped request may be asked again.
    { retry: "read-only" },
  );
}

/** Ask the pool for the statement: this also brings its books up to the chain. */
async function settle(treasury: string): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await fetch(`${pool.url}/v1/treasuries/${treasury}/statement`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}
// biome-ignore lint/suspicious/noExplicitAny: a parsed statement under test
type St = any;
const assetOf = (st: St, key: string): St => st.assets.find((a: St) => a.asset === key);

async function smartLane(): Promise<void> {
  const smartArgs = [
    "treasury",
    "create",
    "smart",
    "--name",
    "story treasury",
    "--signer",
    "alice",
    "--signer",
    "bob",
    "--signer",
    "carol",
    "--governance-threshold",
    "2",
    "--payout-threshold",
    "2",
    "--limit",
    "10",
    "--key",
    "alice",
    "--passphrase-stdin",
    "--same-passphrase",
    "--keys-dir",
    keys,
    ...where,
  ];
  await smart.step(
    "`carried treasury create smart` shows its plan and sends nothing without the plan's code; with the code it creates the treasury, proves governance, removes the bootstrap rule and registers the books at the verified creation",
    async () => {
      const before = (await loadClassicAccount(horizon, alice.publicKey())).sequence;
      const plan = await carried([...smartArgs, "--json"], { stdin: [PASS], env: envOf("smart") });
      if (plan.code !== 2)
        throw new Error(`the plan run exited ${plan.code}: ${text(plan).slice(-300)}`);
      if (!/Rules/i.test(plan.stderr) || !/alice/.test(plan.stderr))
        throw new Error("the plan was not printed");
      onScreen("smart", plan.stderr.split("\n").slice(0, 40));
      const after = (await loadClassicAccount(horizon, alice.publicKey())).sequence;
      if (after !== before) throw new Error("the payer's sequence moved: something was sent");
      const code = (/Add --expect (\S+)/.exec(text(plan)) ??
        /--expect (\S+)/.exec(text(plan)))?.[1];
      if (!code) throw new Error(`no plan code in: ${text(plan).slice(-300)}`);
      const made = (await ok("smart", [...smartArgs, "--expect", code], [PASS])).json;
      T = made.account as string;
      payoutRule = made.payoutRuleId as number;
      if (made.mode !== "full" || !made.complete || !made.safeToFund)
        throw new Error(
          `mode ${made.mode}, complete ${made.complete}, safeToFund ${made.safeToFund}`,
        );
      if (!made.registered) throw new Error("the books were not registered");
      const state = await readSmartState(
        server,
        network,
        T,
        TESTNET_READ_SOURCE,
        TESTNET_POLICIES,
        {},
      );
      if (state.rules.some((r) => r.scope.kind === "default" || r.id === 0))
        throw new Error("a Default rule is still on the treasury");
      const book = await client.bookStatus(T);
      if (book.kind !== "smart" || !book.atCreation)
        throw new Error(`registration: ${JSON.stringify(book)}`);
      const hashes = (made.steps as { txHash: string | null }[])
        .map((s) => s.txHash)
        .filter((h): h is string => h !== null);
      await allOnChain(hashes);
      return `the plan run exited 2 and left the payer's sequence at ${before}; ${T} created with ${state.rules.length} rules, no Default rule, payout rule ${payoutRule} limited to 10 XLM, books registered at creation ledger ${book.fromLedger}; ${links(hashes)}`;
    },
  );
  await smart.setup("fund the new treasury with 15 XLM", async () =>
    explorer(await sendNative(alice, need(T, "the treasury"), 15n * XLM)),
  );

  // Refusals against this treasury, by simulation: nothing is deployed or sent.
  await smart.refusal(
    "a payout declared under the removed Default rule is refused: the treasury has no Default rule to bypass its own",
    () => simulate(0, 3),
    /does not exist/,
    { retry: "read-only" },
  );
  await smart.refusal(
    "a payout above the payout rule's limit (12 XLM against 10 XLM) is refused when it is created, naming the limit",
    async () => {
      const a = as("alice");
      const r = await carried(
        [
          "propose",
          "smart",
          ...where,
          "--treasury",
          need(T, "the treasury"),
          "--rule",
          String(payoutRule),
          "--payee",
          `${(payees[0] as Keypair).publicKey()}:12`,
          "--label",
          "too much",
          ...a.args,
          "--yes",
          "--json",
        ],
        { stdin: a.stdin, env: envOf("smart") },
      );
      if (r.code === 0) throw new Error("it was accepted but should have been refused");
      // The screen names the finding that blocks the line; the error itself only counts the blocked lines.
      const why = r.stderr
        .split("\n")
        .filter((l) => /limit/.test(l))
        .map((l) => l.trim())
        .join(" ");
      throw new Error(`${r.json.error?.message ?? text(r).slice(-200)} ${why}`.trim());
    },
    /more than the whole limit of 10 XLM/,
  );
  await smart.refusal(
    "a payout with one signature where the rule needs two is refused with a plain reason, simulated",
    () => simulate(payoutRule, 1),
    THRESHOLD_REFUSED,
    { retry: "read-only" },
  );

  // One payout, from propose to execute.
  await smart.step(
    "one payout of two lines goes from `carried propose` through two separate approve processes to `carried execute`, with the full decode on screen",
    async () => {
      const a = as("alice");
      const before = await Promise.all(payees.slice(0, 2).map((p) => nativeBalance(p.publicKey())));
      const made = await ok(
        "smart",
        [
          "propose",
          "smart",
          ...where,
          "--treasury",
          need(T, "the treasury"),
          "--rule",
          String(payoutRule),
          "--payee",
          `${(payees[0] as Keypair).publicKey()}:2`,
          "--payee",
          `${(payees[1] as Keypair).publicKey()}:3`,
          "--label",
          "story payout",
          ...a.args,
          "--yes",
        ],
        a.stdin,
      );
      proposalId = made.json.id as string;
      const bob = as("bob");
      const one = await ok(
        "smart",
        ["approve", proposalId, ...where, ...bob.args, "--yes"],
        bob.stdin,
      );
      const shown = shownDecode(one.stderr);
      onScreen("smart", shown);
      const carol = as("carol");
      const two = await ok(
        "smart",
        ["approve", proposalId, ...where, ...carol.args, "--yes"],
        carol.stdin,
      );
      if (two.json.status !== "ready")
        throw new Error(`status ${two.json.status} after two approvals`);
      const run = await ok(
        "smart",
        ["execute", proposalId, ...where, "--key-stdin", "--expect", short(proposalId)],
        [alice.secret()],
      );
      if (run.json.status !== "executed") throw new Error(`status ${run.json.status}`);
      payoutTxs = txsOf(run.json);
      await allOnChain(payoutTxs);
      const after = await Promise.all(payees.slice(0, 2).map((p) => nativeBalance(p.publicKey())));
      const got = after.map((b, i) => b - (before[i] ?? 0n));
      if (got[0] !== 2n * XLM || got[1] !== 3n * XLM)
        throw new Error(`the payees received ${got.join(" and ")} stroops, not 2 and 3 XLM`);
      return `proposal ${short(proposalId)}; the second signer saw: ${decodeEvidence(shown)}; payees received 2 and 3 XLM; ${links(payoutTxs)}`;
    },
  );
  await smart.step(
    "`carried verify` recomputes the executed proposal from the pool's copy and shows the independent check's result",
    async () => {
      const r = await ok("smart", ["verify", need(proposalId, "the payout"), ...where]);
      if (!r.json.ok) throw new Error("verify did not pass");
      const ind = r.json.independent as { available: boolean; checks: unknown[]; failed: number };
      if (ind.failed !== 0) throw new Error("the independent implementation disagrees");
      // Without the Rust binary the claim's second half cannot be checked: say so, never PASS.
      if (!rustBuilt || !ind.available)
        throw new Skip(
          "the independent Rust check is not built here (run npm run digest:build); the recomputation itself verified",
        );
      return `verified; the independent Rust check ran ${ind.checks.length} comparisons and agrees`;
    },
    { retry: "read-only" },
  );

  // The pool lies about this payout.
  await tampered(
    "a changed amount",
    "amount",
    /tampered: .*(stated call differs|does not verify)/s,
  );
  await tampered(
    "a changed recipient",
    "recipient",
    /tampered: .*(stated call differs|does not verify)/s,
  );
  await tampered("a changed digest", "digest", /tampered: .*digest does not match/s);

  // The books.
  await smart.setup("a stranger sends one stroop of dust to the treasury", async () =>
    explorer(await sendNative(payees[2] as Keypair, need(T, "the treasury"), 1n)),
  );
  await smart.step(
    "the books of this treasury, registered at its creation, prove: opening zero plus every movement equals the chain's balance at the same ledger",
    async () => {
      await settle(need(T, "the treasury"));
      const r = await ok("smart", ["books", T, ...where, "--all"]);
      statement = r.json.statement as St;
      const st = statement as St;
      const xlm = assetOf(st, "native");
      if (!st.proven || xlm.proof.status !== "holds")
        throw new Error(`${JSON.stringify(xlm.proof)} ${(st.notes as string[]).join(" | ")}`);
      if (st.opening.kind !== "creation") throw new Error(`the opening is ${st.opening.kind}`);
      const into = xlm.lines.filter((l: St) => BigInt(l.movement.delta) > 0n).length;
      return `ledger ${xlm.proof.chain.ledger}: opening from the creation, ${xlm.lines.length} movements (${into} in, ${xlm.lines.length - into} out), closing ${xlm.closing} equals the chain; ${links(payoutTxs)}`;
    },
    { retry: "read-only" },
  );
  await smart.step(
    "the one-stroop transfer shows in its own dust bucket with its sender named, and still counts in the proof",
    async () => {
      const st = need(statement, "the statement") as St;
      const xlm = assetOf(st, "native");
      const sender = (payees[2] as Keypair).publicKey();
      if (xlm.dust.count !== 1 || xlm.dust.total !== "1" || xlm.dust.senders[0]?.address !== sender)
        throw new Error(JSON.stringify(xlm.dust));
      if (!st.proven) throw new Error("dust broke the proof");
      return `1 transfer of 1 stroop from ${sender}, flagged on its line and inside the closing balance ${xlm.closing}`;
    },
  );
  await smart.step(
    "an audit pack is written and `carried audit verify` re-checks it against the chain",
    async () => {
      packFile = join(scratch, "story-audit.json");
      await ok("smart", ["audit", "pack", need(T, "the treasury"), ...where, "--out", packFile]);
      let r = await ok("smart", ["audit", "verify", packFile]);
      // When the chain moved between its two reads, verify itself says "try again" or could not read the balance. It only reads
      // (nothing is sent), so asking again is safe; at most twice more, and the answer is shown as it is.
      for (let i = 0; i < 2; i++) {
        const moved = (r.json.checks as St[]).some(
          (c) =>
            c.status === "cannot-check" && /try again|could not be read/.test(JSON.stringify(c)),
        );
        if (!moved) break;
        await new Promise((res) => setTimeout(res, 3000));
        r = await ok("smart", ["audit", "verify", packFile]);
      }
      if (!r.json.ok) throw new Error(JSON.stringify(r.json.checks));
      const held = (r.json.checks as St[]).filter((c) => c.status === "holds").map((c) => c.id);
      const cannot = (r.json.checks as St[])
        .filter((c) => c.status === "cannot-check")
        .map((c) => c.id);
      for (const id of [
        "pack-unchanged",
        "arithmetic",
        "proposals",
        "movements",
        "balance-now",
        "provenance",
      ])
        if (!held.includes(id))
          throw new Error(`held ${held.join(",")}; cannot ${cannot.join(",")}`);
      return `holds: ${held.join(", ")}${cannot.length > 0 ? `; cannot check: ${cannot.join(", ")}` : ""}`;
    },
  );
  await smart.step("the same pack with one amount changed by one stroop is refused", async () => {
    const pack = JSON.parse(readFileSync(need(packFile, "the audit pack"), "utf8"));
    const line = pack.statement.assets[0].lines.find((l: St) => BigInt(l.movement.delta) < 0n);
    line.movement.delta = String(BigInt(line.movement.delta) + 1n);
    const edited = join(scratch, "story-audit-edited.json");
    writeFileSync(edited, JSON.stringify(pack));
    const r = await carried(["audit", "verify", edited, "--json"], { env: envOf("smart") });
    const failed =
      (r.json.checks as St[] | undefined)?.filter((c) => c.status === "failed").map((c) => c.id) ??
      [];
    if (r.code !== 1 || !failed.includes("pack-unchanged") || !failed.includes("arithmetic"))
      throw new Error(`exit ${r.code}, failed: ${failed.join(",")}`);
    return `one amount changed by one stroop: exit ${r.code}, failed checks: ${failed.join(", ")}`;
  });
}

// ------------------------------------------------------------------ the classic lane

async function classicLane(): Promise<void> {
  const ops = (people.ops as Keypair).publicKey();
  const classicArgs = [
    "treasury",
    "create",
    "classic",
    "--key",
    "ops",
    "--signer",
    "c1",
    "--signer",
    "c2",
    "--signer",
    `${plainSigner}:1`,
    "--medium",
    "2",
    "--name",
    "story classic",
    "--passphrase-stdin",
    "--keys-dir",
    keys,
  ];
  await classic.step(
    "`carried treasury create classic` shows its plan and changes nothing without the code; with it the funded single-key account becomes a 2 of 3 treasury, read back and X-rayed",
    async () => {
      const plan = await carried([...classicArgs, "--json"], {
        stdin: [PASS],
        env: envOf("classic"),
      });
      if (plan.code === 0) throw new Error("it ran without a confirmation");
      if (!/--expect/.test(text(plan)))
        throw new Error(`no hint about --expect: ${text(plan).slice(-300)}`);
      const unchanged = await loadClassicAccount(horizon, ops);
      if (unchanged.signers.filter((s) => s.weight > 0).length !== 1)
        throw new Error("the account changed before it was confirmed");
      const made = (await ok("classic", [...classicArgs, "--expect", ops.slice(-8)], [PASS])).json;
      if (!made.matchesPlan) throw new Error("the account does not read back as planned");
      if (!made.xray) throw new Error("no X-ray was printed");
      const after = await loadClassicAccount(horizon, ops);
      const live = after.signers.filter((s) => s.weight > 0);
      if (live.length !== 3 || after.thresholds.medium !== 2)
        throw new Error(`${live.length} signers, thresholds ${JSON.stringify(after.thresholds)}`);
      await allOnChain([made.transaction as string]);
      return `account ${ops}: 3 signers, payments need 2; ${explorer(made.transaction as string)}`;
    },
  );
  let id = "";
  await classic.setup(
    "a payout of 2 XLM is proposed and signed by the first of two needed signers",
    async () => {
      const a = as("c1");
      const made = await ok(
        "classic",
        [
          "propose",
          "classic",
          ...where,
          "--treasury",
          ops,
          "--payee",
          `${(payees[2] as Keypair).publicKey()}:2`,
          "--label",
          "story classic payout",
          ...a.args,
          "--yes",
        ],
        a.stdin,
      );
      id = made.json.id as string;
      const one = await ok("classic", ["approve", id, ...where, ...a.args, "--yes"], a.stdin);
      onScreen("classic", shownDecode(one.stderr));
      return `proposal ${short(id)}, status ${one.json.status}`;
    },
  );
  await classic.refusal(
    "the network refuses the payout signed by one signer",
    async () => {
      const view = await client.fetch(need(id, "the classic proposal"));
      const chunk = view.proposal.chunks[0]?.signable as Parameters<typeof signClassic>[0];
      const one = mergeClassicSignatures(chunk, [
        signClassic(roundTrip(chunk), people.c1 as Keypair),
      ]);
      await submitClassic(horizon, one);
    },
    /tx_bad_auth/,
  );
  await classic.step(
    "the second signer approves and two signatures pay, through a fee-bump paid by another account, the treasury paying nothing for the fee",
    async () => {
      const before = await nativeBalance(ops);
      const b = as("c2");
      const two = await ok(
        "classic",
        ["approve", need(id, "the classic proposal"), ...where, ...b.args, "--yes"],
        b.stdin,
      );
      if (two.json.status !== "ready") throw new Error(`status ${two.json.status}`);
      const run = await ok(
        "classic",
        ["execute", id, ...where, "--key-stdin", "--expect", short(id)],
        [alice.secret()],
      );
      if (run.json.status !== "executed") throw new Error(`status ${run.json.status}`);
      const hashes = txsOf(run.json);
      const hash = hashes[0] ?? "";
      const tx = (await horizon.transactions().transaction(hash).call()) as unknown as {
        fee_account: string;
        source_account: string;
        fee_charged: string;
        fee_bump_transaction?: { hash: string };
        inner_transaction?: { hash: string };
      };
      if (!tx.fee_bump_transaction || !tx.inner_transaction)
        throw new Error("the transaction on the chain is not a fee-bump");
      if (tx.fee_account !== alice.publicKey())
        throw new Error(`the fee source is ${tx.fee_account}`);
      if (tx.source_account !== ops) throw new Error(`the inner source is ${tx.source_account}`);
      const after = await nativeBalance(ops);
      if (before - after !== 2n * XLM)
        throw new Error(`the treasury fell by ${before - after} stroops, not only the 2 XLM paid`);
      return `fee-bump paid by the executor (charged ${tx.fee_charged} stroops), the treasury fell by exactly the 2 XLM paid; ${links(hashes)}`;
    },
  );
}

/** A lane that throws outside its checks is a failed setup, not a crash that loses the other lane's results. */
async function guarded(lane: Lane, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    lane.entries.push({
      kind: "setup",
      title: `the ${lane.name} lane ran to its end`,
      ok: false,
      note: e instanceof Error ? e.message : String(e),
    });
  }
}

try {
  if (ready) {
    // Both lanes start now; their results are recorded below in a fixed order.
    await Promise.all([guarded(smart, smartLane), guarded(classic, classicLane)]);
  }
} finally {
  proxy.close();
  stopPools();
}

beginSet("story");
recordLanes("story", [shared, smart, classic]);

// Real data, read only: its claims keep their own ids, mainnet.01 and mainnet.02.
beginSet("mainnet");
try {
  await import("./mainnet.js");
} catch (e) {
  if (!(e instanceof ScriptEnded)) throw e;
}
rmSync(scratch, { recursive: true, force: true });
console.log(
  `--- story lanes and mainnet took ${Math.round((Date.now() - TOTAL_STARTED) / 1000)} s`,
);
