import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AssetStatement,
  type AuditCheck,
  address,
  approvalsRequired,
  TESTNET_CONTRACTS as C,
  createHorizon,
  draftTransferPayout,
  i128,
  loadClassicAccount,
  mergeClassicSignatures,
  PoolClient,
  prepareExecution,
  readContract,
  readSmartState,
  type Statement,
  type StatementLine,
  signClassic,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import {
  Account,
  Keypair,
  Operation,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  carried,
  carriedRefused,
  keystoreAs,
  LIVE_PASSPHRASE,
  type Run,
  text,
  txsOf,
} from "./carried-driver.js";
import {
  assertDecodeShows,
  decodeEvidence,
  roundTrip,
  shortId,
  shownDecode,
  THRESHOLD_REFUSED,
} from "./checks.js";
import { beginSet } from "./claims.js";
import { settleBooks, startLyingPool, startPool, stopPools } from "./localpool.js";
import { scratchDir } from "./scratch.js";
import { type Entry, Lane, recordLanes } from "./story-lanes.js";
import { setupFee, submitClassic } from "./submit.js";
import {
  allOnChain,
  ed25519Approver,
  explorer,
  funded,
  links,
  mode,
  nativeBalance,
  network,
  ScriptEnded,
  sendNative,
  server,
  XLM,
} from "./support.js";
import { digestBuilt, skipForTooling } from "./tooling.js";

/**
 * The story: ONE treasury used from start to finish, through the real `carried` program in
 * separate processes, on the test network. `npm run demo -- --only story`.
 *
 * Smart lane: create the treasury (`carried treasury create smart`), turn private reads on and
 * issue the lane's read token (the evidence of the creation claim), try to break it (three
 * refusals: two by simulation and one by the product's own limit check when the payout is
 * created; nothing is sent), pay out of it (propose, two approvals, execute),
 * let the pool lie about that proposal, then prove its books and verify its audit pack.
 * Both treasuries have four signers: three whose keys are here and a backup key kept elsewhere.
 * Classic lane, at the same time: a classic 2 of 4 treasury where the network refuses one
 * signature and two signatures pay through a fee-bump. After both, one read-only claim reads the
 * smart treasury's authority map (`carried authority`). Then two read-only mainnet claims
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

const scratch = scratchDir("story");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const horizon = createHorizon(network);
const TOTAL_STARTED = Date.now();

// The one funded account of the run: it signs for the smart treasury, pays the fees of every
// execute, and creates the payees, the classic account and the smart treasury's money.
const alice = await funded("creator");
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
// The backup keys: only their addresses are here, as for a key kept offline.
const backupSigner = Keypair.random().publicKey();
const classicBackup = Keypair.random().publicKey();

const shared = new Lane("setup");
const smart = new Lane("smart");
const classic = new Lane("classic");
// Runs after both lanes and is recorded last, so the ids of the claims before it never move.
const reading = new Lane("reading");

const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const client = new PoolClient({ baseUrl: pool.url, chain: false });
mode.poolBuild = (await client.health()).build;
/** Each lane has its own payee book and sent-record directory: two lanes never write the same file. */
const envOf = (lane: string): NodeJS.ProcessEnv => scratch.laneEnv(lane);
const as = keystoreAs(keys);

/** Run `carried` with --json and give the whole run, or throw the command's own refusal. */
async function ok(
  lane: string,
  args: readonly string[],
  stdin: readonly string[] = [],
): Promise<Run> {
  const r = await carried([...args, "--json"], { stdin, env: envOf(lane) });
  if (r.code !== 0) {
    const e = r.json.error as { code: string; message: string } | undefined;
    // The command is named, so a refusal such as "No proposal has this id" says which step of a claim met it.
    throw new Error(
      e
        ? `carried ${args[0]} said ${e.code}: ${e.message}`
        : `carried ${args[0]} exited ${r.code}: ${text(r).slice(-300)}`,
    );
  }
  return r;
}

const need = <T>(value: T | undefined | "", what: string): T => {
  if (value === undefined || value === "")
    throw new Error(`${what} was not made, so this could not run`);
  return value as T;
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
      fee: await setupFee(horizon),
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

let T = "";
/** The read token of the smart treasury, once its signers turned private reads on. */
let readToken = "";
let payoutRule = 0;
let proposalId = "";
/** The entries later claims need: a claim that needs one that did not pass is not run (see story-lanes.ts). */
let created: Entry | undefined;
let treasuryFunded: Entry | undefined;
let payoutRan: Entry | undefined;
let dustSent: Entry | undefined;
let booksProved: Entry | undefined;
let auditRan: Entry | undefined;
const gate = (...entries: (Entry | undefined)[]): Entry[] =>
  entries.filter((e): e is Entry => e !== undefined);
let payoutTxs: string[] = [];
let statement: Statement | undefined;
let packFile = "";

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

// A pool that lies, between the signer's process and the real pool.
const outsider = Keypair.random();
const liar = await startLyingPool(pool.url, {
  amount: (answer) => {
    answer.proposal.chunks[0].signable.call.args[2] = i128(999n * XLM).toXDR("base64");
  },
  recipient: (answer) => {
    answer.proposal.chunks[0].signable.call.args[1] = address(outsider.publicKey()).toXDR("base64");
  },
  digest: (answer) => {
    answer.proposal.chunks[0].signable.digest = "11".repeat(32);
  },
});

async function tampered(what: string, forge: string, pattern: RegExp): Promise<void> {
  await smart.refusal(
    `a pool that serves ${what} of this payout is refused when a signer inspects it`,
    () =>
      liar.lying(forge, async () => {
        const r = await carriedRefused(
          ["inspect", need(proposalId, "the payout"), "--pool", liar.url],
          { env: envOf("smart") },
        );
        throw new Error(`${r.code}: ${r.message}`);
      }),
    pattern,
    // A read through the proxy: nothing is sent, so a dropped request may be asked again.
    { retry: "read-only", needs: gate(payoutRan) },
  );
}

const assetOf = (st: Statement, key: string): AssetStatement => {
  const found = st.assets.find((a) => a.asset === key);
  if (!found) throw new Error(`the statement has no ${key} line`);
  return found;
};

/**
 * Opening plus every movement, added up here, must be the closing balance, the balance the proof
 * read from the chain and the balance the token itself answers with now.
 */
async function addedUp(xlm: AssetStatement): Promise<bigint> {
  const sum = xlm.lines.reduce((n, l) => n + BigInt(l.movement.delta), BigInt(xlm.opening));
  const held = scValToNative(
    await readContract(server, network, TESTNET_READ_SOURCE, C.nativeAsset, "balance", [
      address(T),
    ]),
  ) as bigint;
  const proved = BigInt(xlm.proof.chain?.balance ?? -1);
  if (sum !== BigInt(xlm.closing) || sum !== proved || sum !== held)
    throw new Error(
      `opening plus movements is ${sum}, closing ${xlm.closing}, proof ${proved}, the chain now ${held}`,
    );
  return sum;
}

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
    "--signer",
    `ed25519:${backupSigner}`,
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
    "`carried treasury create smart` shows its plan and sends nothing without the plan's code; with the code it creates a treasury of three signers and a backup key at the default thresholds (payments 2 of 4, changes 3 of 4) with no warning, proves governance, removes the bootstrap rule, registers the books at the verified creation and extends the treasury's own entries to 90 days",
    async () => {
      const before = (await loadClassicAccount(horizon, alice.publicKey())).sequence;
      const plan = await carried([...smartArgs, "--json"], { stdin: [PASS], env: envOf("smart") });
      if (plan.code !== 2)
        throw new Error(`the plan run exited ${plan.code}: ${text(plan).slice(-300)}`);
      if (!/Rules/i.test(plan.stderr) || !/alice/.test(plan.stderr))
        throw new Error("the plan was not printed");
      onScreen("smart", plan.stderr.split("\n").slice(0, 40));
      const raised = plan.stderr.split("\n").find((l) => /^\s*(WARNING|CRITICAL)\b/.test(l));
      if (raised) throw new Error(`the plan raises: ${raised.trim()}`);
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
      const worse = (made.findings as { severity: string; code: string }[]).filter(
        (f) => f.severity !== "info",
      );
      if (worse.length > 0)
        throw new Error(`the finished treasury has ${worse.map((f) => f.code).join(", ")}`);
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
      const shape = state.rules
        .map((r) => `${r.name} ${approvalsRequired(r)} of ${r.signers.length}`)
        .sort()
        .join(", ");
      if (shape !== "governance 3 of 4, payout XLM 2 of 4")
        throw new Error(`the rules on the chain are: ${shape}`);
      const book = await client.bookStatus(T);
      if (book.kind !== "smart" || !book.atCreation)
        throw new Error(`registration: ${JSON.stringify(book)}`);
      const steps = made.steps as { step: string; txHash: string | null }[];
      if (!steps.some((s) => s.step === "governance rule authorizes a real call" && s.txHash))
        throw new Error("no transaction proved the governance rule");
      const hashes = steps.map((s) => s.txHash).filter((h): h is string => h !== null);
      const rent = made.rent as { extended: boolean; entries: number; transactions: string[] };
      if (!rent.extended || rent.entries < 5)
        throw new Error(`the rent was not extended: ${JSON.stringify(rent)}`);
      hashes.push(...rent.transactions);
      await allOnChain(hashes);
      const own = (await ok("smart", ["health", T])).json.entries as {
        address?: string;
        role: string;
        daysLeft?: number;
      }[];
      const mine = own.filter((e) => e.address === T || e.role === "storage");
      if (!mine.some((e) => e.address === T))
        throw new Error("health lists no entry of the treasury");
      const least = Math.min(...mine.map((e) => e.daysLeft ?? 0));
      if (least < 89) throw new Error(`an own entry has only ${least.toFixed(1)} days left`);
      // From here on the treasury is read only with a token: the lane's own program keeps it and sends it.
      const a = as("alice");
      await ok("smart", ["treasury", "private", "on", T, ...where, ...a.args, "--yes"], a.stdin);
      const issued = (
        await ok(
          "smart",
          ["treasury", "read-token", "issue", T, ...where, ...a.args, "--yes"],
          a.stdin,
        )
      ).json;
      readToken = need(issued.token as string, "the read token");
      // The lying pool below is a second address of the same pool: the lane keeps the token for it too.
      await ok(
        "smart",
        ["treasury", "read-token", "save", T, "--pool", liar.url, "--token-stdin"],
        [readToken],
      );
      const tokenFile = join(
        need(envOf("smart").CARRIED_STATE_DIR, "the lane's state"),
        "read-tokens.json",
      );
      if ((statSync(tokenFile).mode & 0o777) !== 0o600)
        throw new Error("the token file is not mode 600");
      const withToken = await new PoolClient({
        baseUrl: pool.url,
        chain: false,
        readTokens: () => [readToken],
      }).listReadTokens(T);
      if (!withToken.items.some((t) => t.id === issued.id))
        throw new Error("the pool does not accept the token it issued");
      const withoutToken = await client.listReadTokens(T).then(
        (r) => r.items.length,
        () => 0,
      );
      if (withoutToken !== 0) throw new Error("the pool listed the tokens to a reader without one");
      return `the plan run exited 2 and left the payer's sequence at ${before}; ${T} created with ${state.rules.length} rules, no Default rule, payout rule ${payoutRule} limited to 10 XLM, books registered at creation ledger ${book.fromLedger}; ${rent.entries} own entries extended, the least has ${least.toFixed(1)} days left; private reads turned on and token ${String(issued.id)} issued by alice, kept in a mode 600 file of this lane and refused to a reader without it, so every later read of this treasury in this lane goes with the token; ${links(hashes)}`;
    },
  );
  created = smart.last();
  await smart.setup(
    "fund the new treasury with 15 XLM and give the balance entry that makes the same rent",
    async () => {
      const treasury = need(T, "the treasury");
      const funded = await sendNative(alice, treasury, 15n * XLM);
      // The entry starts with 30 days, which health already calls expiring soon.
      const a = as("alice");
      const dry = (await ok("smart", ["extend", treasury, "--dry-run"])).json;
      await ok(
        "smart",
        ["extend", treasury, "--expect", need(dry.code as string, "the plan code"), ...a.args],
        a.stdin,
      );
      const entries = (await ok("smart", ["health", treasury])).json.entries as {
        address?: string;
        role: string;
        daysLeft?: number;
      }[];
      const mine = entries.filter(
        (e) => e.address === treasury || e.role === "storage" || e.role === "balance",
      );
      const least = Math.min(...mine.map((e) => e.daysLeft ?? 0));
      if (!mine.some((e) => e.role === "balance") || least < 89)
        throw new Error(`after funding an entry of the treasury has ${least.toFixed(1)} days left`);
      return `${explorer(funded)}; every entry of the treasury has ${least.toFixed(1)} days or more`;
    },
    gate(created),
  );
  treasuryFunded = smart.last();

  // Refusals against this treasury, by simulation: nothing is deployed or sent.
  await smart.refusal(
    "a payout declared under the removed Default rule is refused: the treasury has no Default rule to bypass its own",
    () => simulate(0, 3),
    /The chosen context rule does not exist on this account/,
    { retry: "read-only", needs: gate(created) },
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
    { needs: gate(created) },
  );
  await smart.refusal(
    "a payout with one signature where the rule needs two is refused with a plain reason, simulated",
    () => simulate(payoutRule, 1),
    THRESHOLD_REFUSED,
    { retry: "read-only", needs: gate(created) },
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
      assertDecodeShows(shown, [
        { payee: (payees[0] as Keypair).publicKey(), amount: 2 },
        { payee: (payees[1] as Keypair).publicKey(), amount: 3 },
      ]);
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
        ["execute", proposalId, ...where, "--key-stdin", "--expect", shortId(proposalId)],
        [alice.secret()],
      );
      if (run.json.status !== "executed") throw new Error(`status ${run.json.status}`);
      payoutTxs = txsOf(run.json);
      await allOnChain(payoutTxs);
      const after = await Promise.all(payees.slice(0, 2).map((p) => nativeBalance(p.publicKey())));
      const got = after.map((b, i) => b - (before[i] ?? 0n));
      if (got[0] !== 2n * XLM || got[1] !== 3n * XLM)
        throw new Error(`the payees received ${got.join(" and ")} stroops, not 2 and 3 XLM`);
      return `proposal ${shortId(proposalId)}; the second signer saw: ${decodeEvidence(shown)}; payees received 2 and 3 XLM; ${links(payoutTxs)}`;
    },
    { needs: gate(created, treasuryFunded) },
  );
  payoutRan = smart.last();
  await smart.step(
    "`carried verify` recomputes the executed proposal from the pool's copy and shows the independent check's result",
    async () => {
      const r = await ok("smart", ["verify", need(proposalId, "the payout"), ...where]);
      if (!r.json.ok) throw new Error("verify did not pass");
      const ind = r.json.independent as {
        available: boolean;
        checks: { ok: boolean }[];
        failed: number;
      };
      if (ind.failed !== 0) throw new Error("the independent implementation disagrees");
      // Without the Rust binary the claim's second half cannot be checked: say so, never PASS.
      if (!digestBuilt() || !ind.available)
        skipForTooling(
          "the independent Rust check is not built here (run npm run digest:build); the recomputation itself verified",
        );
      if (ind.checks.length === 0 || !ind.checks.every((c) => c.ok === true))
        throw new Error(`the independent check's comparisons: ${JSON.stringify(ind.checks)}`);
      return `verified; the independent Rust check ran ${ind.checks.length} comparisons and agrees`;
    },
    { retry: "read-only", needs: gate(payoutRan) },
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
  await smart.setup(
    "a stranger sends one stroop of dust to the treasury",
    async () => explorer(await sendNative(payees[2] as Keypair, need(T, "the treasury"), 1n)),
    gate(created),
  );
  dustSent = smart.last();
  await smart.step(
    "the books of this treasury, registered at its creation, prove: opening zero plus every movement equals the chain's balance at the same ledger",
    async () => {
      await settleBooks(pool.url, need(T, "the treasury"), need(readToken, "the read token"));
      const r = await ok("smart", ["books", T, ...where, "--all"]);
      const st = r.json.statement as Statement;
      statement = st;
      const xlm = assetOf(st, "native");
      if (!st.proven || xlm.proof.status !== "holds")
        throw new Error(`${JSON.stringify(xlm.proof)} ${st.notes.join(" | ")}`);
      if (st.opening.kind !== "creation") throw new Error(`the opening is ${st.opening.kind}`);
      if (xlm.opening !== "0") throw new Error(`the opening balance is ${xlm.opening}`);
      await addedUp(xlm);
      const into = xlm.lines.filter((l) => BigInt(l.movement.delta) > 0n).length;
      return `ledger ${xlm.proof.chain?.ledger}: opening from the creation, ${xlm.lines.length} movements (${into} in, ${xlm.lines.length - into} out), closing ${xlm.closing} equals the chain; ${links(payoutTxs)}`;
    },
    { retry: "read-only", needs: gate(created) },
  );
  booksProved = smart.last();
  await smart.step(
    "the one-stroop transfer shows in its own dust bucket with its sender named, and still counts in the proof",
    async () => {
      const st = need(statement, "the statement");
      const xlm = assetOf(st, "native");
      const sender = (payees[2] as Keypair).publicKey();
      if (xlm.dust.count !== 1 || xlm.dust.total !== "1" || xlm.dust.senders[0]?.address !== sender)
        throw new Error(JSON.stringify(xlm.dust));
      const line = xlm.lines.find((l) => l.dust && l.movement.counterparty === sender);
      if (line?.movement.delta !== "1") throw new Error("no line is flagged as the dust");
      // The sum includes that line: without its one stroop it would not equal the chain.
      await addedUp(xlm);
      return `1 transfer of 1 stroop from ${sender}, flagged on its line and inside the closing balance ${xlm.closing}`;
    },
    { needs: gate(booksProved, dustSent) },
  );
  await smart.step(
    "an audit pack is written and `carried audit verify` re-checks it against the chain",
    async () => {
      packFile = scratch.path("story-audit.json");
      await ok("smart", ["audit", "pack", need(T, "the treasury"), ...where, "--out", packFile]);
      let r = await ok("smart", ["audit", "verify", packFile]);
      // When the chain moved between its two reads, verify itself says "try again" or could not read the balance. It only reads
      // (nothing is sent), so asking again is safe; at most twice more, and the answer is shown as it is.
      for (let i = 0; i < 2; i++) {
        const moved = (r.json.checks as AuditCheck[]).some(
          (c) =>
            c.status === "cannot-check" && /try again|could not be read/.test(JSON.stringify(c)),
        );
        if (!moved) break;
        await new Promise((res) => setTimeout(res, 3000));
        r = await ok("smart", ["audit", "verify", packFile]);
      }
      if (!r.json.ok) throw new Error(JSON.stringify(r.json.checks));
      const held = (r.json.checks as AuditCheck[])
        .filter((c) => c.status === "holds")
        .map((c) => c.id);
      const cannot = (r.json.checks as AuditCheck[])
        .filter((c) => c.status === "cannot-check")
        .map((c) => c.id);
      for (const id of [
        "pack-unchanged",
        "arithmetic",
        "proposals",
        "movements",
        "balance-now",
        "opening",
        "approvers",
        "links",
      ])
        if (!held.includes(id))
          throw new Error(`held ${held.join(",")}; cannot ${cannot.join(",")}`);
      return `holds: ${held.join(", ")}${cannot.length > 0 ? `; cannot check: ${cannot.join(", ")}` : ""}`;
    },
    { needs: gate(created, payoutRan) },
  );
  auditRan = smart.last();
  await smart.step(
    "the same pack with one amount changed by one stroop is refused",
    async () => {
      const pack = JSON.parse(readFileSync(need(packFile, "the audit pack"), "utf8"));
      const line = pack.statement.assets[0].lines.find(
        (l: StatementLine) => BigInt(l.movement.delta) < 0n,
      );
      if (!line) throw new Error("the pack holds no outgoing movement to change by one stroop");
      line.movement.delta = String(BigInt(line.movement.delta) + 1n);
      const edited = scratch.path("story-audit-edited.json");
      writeFileSync(edited, JSON.stringify(pack));
      const r = await carried(["audit", "verify", edited, "--json"], { env: envOf("smart") });
      const failed =
        (r.json.checks as AuditCheck[] | undefined)
          ?.filter((c) => c.status === "failed")
          .map((c) => c.id) ?? [];
      if (r.code !== 1 || !failed.includes("pack-unchanged") || !failed.includes("arithmetic"))
        throw new Error(`exit ${r.code}, failed: ${failed.join(",")}`);
      return `one amount changed by one stroop: exit ${r.code}, failed checks: ${failed.join(", ")}`;
    },
    { needs: gate(auditRan) },
  );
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
    "--signer",
    `${classicBackup}:1`,
    "--name",
    "story classic",
    "--fee",
    "100",
    "--passphrase-stdin",
    "--keys-dir",
    keys,
  ];
  await classic.step(
    "`carried treasury create classic` shows its plan and changes nothing without the code; with it the funded single-key account becomes a treasury of three signers and a backup key where payments need 2 of 4 and changes 3, read back and checked with no warning",
    async () => {
      const before = (await loadClassicAccount(horizon, ops)).sequence;
      const plan = await carried([...classicArgs, "--json"], {
        stdin: [PASS],
        env: envOf("classic"),
      });
      if (plan.code === 0) throw new Error("it ran without a confirmation");
      if (!/--expect/.test(text(plan)))
        throw new Error(`no hint about --expect: ${text(plan).slice(-300)}`);
      if (
        !/Signers after the change:/.test(plan.stderr) ||
        !/Thresholds: low 2 [^\n]*medium 2 [^\n]*high 3 /.test(plan.stderr)
      )
        throw new Error("the plan was not printed");
      const unchanged = await loadClassicAccount(horizon, ops);
      if (
        unchanged.sequence !== before ||
        unchanged.signers.filter((s) => s.weight > 0).length !== 1
      )
        throw new Error("the account changed before it was confirmed");
      // The code is a hash of the whole transaction, so it comes from the plan, not from the address.
      const dry = (await ok("classic", [...classicArgs, "--dry-run"], [PASS])).json;
      if (!/^[0-9a-f]{8}$/.test(String(dry.token))) throw new Error("the plan shows no code");
      const made = (await ok("classic", [...classicArgs, "--expect", String(dry.token)], [PASS]))
        .json;
      if (!made.matchesPlan) throw new Error("the account does not read back as planned");
      if (!made.check) throw new Error("no check was printed");
      const after = await loadClassicAccount(horizon, ops);
      const live = after.signers.filter((s) => s.weight > 0);
      const t = after.thresholds;
      const got = `${t.low}/${t.medium}/${t.high}`;
      if (live.length !== 4 || got !== "2/2/3")
        throw new Error(`${live.length} signers, thresholds ${got}`);
      if (
        live.some((s) => s.weight !== 1 || s.key === ops) ||
        !live.some((s) => s.key === classicBackup)
      )
        throw new Error("not three signers and the backup key, each of weight 1");
      const found = [
        ...(made.findings as { severity: string; code: string }[]),
        ...(made.check as { findings: { severity: string; code: string }[] }).findings,
      ].filter((f) => f.severity !== "info");
      if (found.length > 0) throw new Error(`it raises ${found.map((f) => f.code).join(", ")}`);
      await allOnChain([made.transaction as string]);
      return `account ${ops}: 4 signers, thresholds ${got}, no warning; ${explorer(made.transaction as string)}`;
    },
  );
  const classicMade = classic.last();
  let id = "";
  await classic.setup("a payout of 2 XLM is proposed and signed by the first of two needed signers", async () => {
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
    return `proposal ${shortId(id)}, status ${one.json.status}`;
  }, [classicMade]);
  const classicProposed = classic.last();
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
    { needs: [classicProposed] },
  );
  const classicRefused = classic.last();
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
        ["execute", id, ...where, "--key-stdin", "--expect", shortId(id)],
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
    { needs: [classicProposed, classicRefused] },
  );
}

/** Read only, after the smart lane: the map of the story treasury as the chain has it. */
async function readingLane(): Promise<void> {
  await reading.step(
    "`carried authority` reads the story treasury's rules from the chain: payouts need 2 of 4 up to 10 XLM, governance needs 3 of 4, and no single key acts alone or stops anything",
    async () => {
      const j = (await ok("smart", ["authority", need(T, "the treasury")])).json;
      const rule = (id: number) => (j.routes as { ruleId: number }[]).find((r) => r.ruleId === id);
      const payout = rule(payoutRule) as { need: number; limit?: { amount: string } } | undefined;
      const caps = j.capabilities as { id: string; fewest: number }[];
      const governance = caps.find((c) => c.id === "governance");
      if (payout?.need !== 2 || payout.limit?.amount !== String(10n * XLM))
        throw new Error(`the payout rule: ${JSON.stringify(payout)}`);
      if (governance?.fewest !== 3) throw new Error(`governance: ${JSON.stringify(governance)}`);
      if ((j.signers as unknown[]).length !== 4)
        throw new Error(`${(j.signers as unknown[]).length} signers, not 4`);
      if (caps.some((c) => c.fewest === 1) || j.aloneKeys.length !== 0 || j.lossStops.length !== 0)
        throw new Error("a single key acts alone or stops something");
      return `rule ${payoutRule} needs ${payout.need} approvals with a limit of ${payout.limit.amount} stroops, governance needs ${governance.fewest} signers, ${(j.signers as unknown[]).length} signers, no key alone, no key whose loss stops anything`;
    },
    { retry: "read-only", needs: gate(created) },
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
    await guarded(reading, readingLane);
  }
} finally {
  liar.close();
  stopPools();
}

beginSet("story");
recordLanes("story", [shared, smart, classic, reading]);

// Real data, read only: its claims keep their own ids, mainnet.01 and mainnet.02.
beginSet("mainnet");
try {
  await import("./mainnet.js");
} catch (e) {
  if (!(e instanceof ScriptEnded)) throw e;
}
scratch.remove();
console.log(
  `--- story lanes and mainnet took ${Math.round((Date.now() - TOTAL_STARTED) / 1000)} s`,
);
