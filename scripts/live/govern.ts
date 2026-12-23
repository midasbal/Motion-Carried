import {
  type AssetStatement,
  address,
  TESTNET_CONTRACTS as C,
  createHorizon,
  ed25519Signer,
  loadClassicAccount,
  PoolClient,
  readContract,
  readSmartState,
  signerId,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import {
  Account,
  Keypair,
  Operation,
  StrKey,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  carried,
  carriedOk,
  carriedRefused,
  type Json,
  keystoreAs,
  LIVE_PASSPHRASE,
  type Run,
  text,
  txsOf,
} from "./carried-driver.js";
import { shortId } from "./checks.js";
import { startPool, stopPools } from "./localpool.js";
import { scratchDir } from "./scratch.js";
import { submitClassic } from "./submit.js";
import {
  allOnChain,
  createAccounts,
  explorer,
  finish,
  funded,
  links,
  nativeBalance,
  network,
  noteFaucetCall,
  sendNative,
  server,
  setup,
  step,
  waitForLedgerPast,
  XLM,
} from "./support.js";

/**
 * Create and govern, end to end, through the real `carried` program only: keys, creation of both
 * treasury kinds, payouts, every governance change, the bridge to a classic multisig, all as
 * separate processes against a pool started here, on the test network.
 *
 * What is NOT done through `carried`, because it has no command for it: asking the faucet for the
 * funder's own account, creating the payees' accounts, funding the classic accounts that the
 * treasuries are made from, and sending XLM to a new treasury's address. Those use a throwaway
 * funded key held only in this process. Reads of the chain for assertions use the library.
 */
const scratch = scratchDir("govern");
const keys = scratch.path("keys");
const teamKeys = scratch.path("keys-team");
const PASS = LIVE_PASSPHRASE;

const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const as = keystoreAs(keys);
const horizon = createHorizon(network);
const client = new PoolClient({ baseUrl: pool.url, chain: false });

/** Every proposal the pool holds for a treasury, whatever its status. */
const inPool = async (treasury: string): Promise<string> =>
  (await client.listAll(treasury)).items
    .map((i) => i.id)
    .sort()
    .join(" ");

/**
 * Each asset's opening plus every movement, added up here, must be the statement's closing balance
 * and the balance its proof read from the chain. Returns that sum per asset.
 */
function addedUp(assets: readonly AssetStatement[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const a of assets) {
    const sum = a.lines.reduce((n, l) => n + BigInt(l.movement.delta), BigInt(a.opening));
    const chain = a.proof.chain;
    if (sum !== BigInt(a.closing) || !chain || chain.error || BigInt(chain.balance) !== sum)
      throw new Error(
        `${a.asset}: opening plus movements is ${sum}, closing ${a.closing}, chain ${chain?.balance}`,
      );
    out.set(a.asset, sum);
  }
  return out;
}

async function newKey(name: string, fund = false, dir = keys): Promise<string> {
  // `key new --fund` is a separate process that asks the faucet itself: the demo counts it.
  if (fund) noteFaucetCall();
  const r = await carriedOk(
    ["key", "new", name, "--keys-dir", dir, "--passphrase-stdin", ...(fund ? ["--fund"] : [])],
    { stdin: [PASS] },
  );
  return r.publicKey as string;
}

async function rulesOf(treasury: string) {
  return (
    await readSmartState(server, network, treasury, TESTNET_READ_SOURCE, TESTNET_POLICIES, {})
  ).rules;
}

const ed = (address: string) =>
  ed25519Signer(C.ed25519Verifier, StrKey.decodeEd25519PublicKey(address));
const hasSigner = (
  rule: { readonly signers: readonly Parameters<typeof signerId>[0][] },
  address: string,
): boolean => rule.signers.some((s) => signerId(s) === signerId(ed(address)));

/** The code a plan asks to be typed, found in the text of the refusal to run it unattended. */
function codeOf(r: Run): string {
  const m = /Add --expect (\S+)/.exec(text(r)) ?? /--expect (\S+)/.exec(text(r));
  if (!m) throw new Error(`no plan code in: ${text(r).slice(-300)}`);
  return m[1] as string;
}

/** A payout proposal posted through `carried propose smart`; returns its id. */
async function propose(
  treasury: string,
  rule: number,
  payees: readonly [string, number][],
  by: string,
  label: string,
): Promise<Json> {
  const a = as(by);
  return carriedOk(
    [
      "propose",
      "smart",
      ...where,
      "--treasury",
      treasury,
      "--rule",
      String(rule),
      ...payees.flatMap(([p, amount]) => ["--payee", `${p}:${amount}`]),
      "--label",
      label,
      ...a.args,
      "--yes",
    ],
    { stdin: a.stdin },
  );
}

const approve = (id: string, by: string, dir = keys): Promise<Json> => {
  const a = as(by, dir);
  return carriedOk(["approve", id, ...where, ...a.args, "--expect", shortId(id)], {
    stdin: a.stdin,
  });
};

const executeAs = (id: string, by: string, extra: string[] = []): Promise<Json> => {
  const a = as(by);
  return carriedOk(["execute", id, ...where, ...a.args, "--expect", shortId(id), ...extra], {
    stdin: a.stdin,
  });
};

type Approver = string | { readonly name: string; readonly dir: string };

/** One governance change from the dry run to the chain: preview, post, approvals, execute. */
async function govern(
  command: string[],
  o: { by: string; approvers: readonly Approver[]; executor?: string },
): Promise<{ dry: Json; id: string; txs: string[]; ran: Json }> {
  const dry = await carriedOk([...command, ...where, "--keys-dir", keys, "--dry-run"]);
  const a = as(o.by);
  const posted = await carriedOk(
    [...command, ...where, ...a.args, "--expect", dry.changeId as string],
    { stdin: a.stdin },
  );
  const id = posted.id as string;
  for (const who of o.approvers) {
    if (typeof who === "string") await approve(id, who);
    else await approve(id, who.name, who.dir);
  }
  const ran = await executeAs(id, o.executor ?? o.by);
  if (ran.status !== "executed") throw new Error(`the change ended ${ran.status}`);
  return { dry, id, txs: txsOf(ran), ran };
}

const impactOf = (dry: Json, id: string): { effect: string; detail: string } | undefined => {
  const items = (dry.plan?.impact?.items ?? dry.impact ?? []) as {
    proposalId: string;
    effect: string;
    detail: string;
  }[];
  return items.find((i) => i.proposalId === id);
};

// ------------------------------------------------------------------ the funder and the keys

const root = await funded("standard");
const payees = Array.from({ length: 7 }, () => Keypair.random());
await setup(
  "payee accounts, made by a helper key (carried has no command to create a plain account)",
  async () => {
    return `${payees.length} accounts ${explorer(await createAccounts(root, payees))}`;
  },
);

async function fundAddress(address: string, xlm: number): Promise<string> {
  const info = await loadClassicAccount(horizon, root.publicKey());
  const tx = new TransactionBuilder(new Account(root.publicKey(), info.sequence), {
    fee: "1000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(Operation.createAccount({ destination: address, startingBalance: String(xlm) }))
    .setTimeout(120)
    .build();
  tx.sign(root);
  return (await submitClassic(horizon, tx)).hash;
}

const addr: Record<string, string> = {};
await step(
  "a new user makes a keystore key and funds it from the faucet, all with `carried key new NAME --fund`",
  async () => {
    addr.alice = await newKey("alice", true);
    const acct = await loadClassicAccount(horizon, addr.alice);
    if (!acct.id) throw new Error("the account was not funded");
    for (const n of ["bob", "carol", "dave", "c1", "c2", "c3", "m1", "m2", "m3", "ops", "bank"]) {
      addr[n] = await newKey(n);
    }
    const list = await carriedOk(["key", "list", "--keys-dir", keys]);
    if (list.keys.length !== 12) throw new Error(`${list.keys.length} keys listed`);
    return `alice ${addr.alice} exists on the ledger (sequence ${acct.sequence}); 12 keys in the keystore`;
  },
);

// ------------------------------------------------------------------ create smart, full mode

const smartArgs = [
  "treasury",
  "create",
  "smart",
  "--name",
  "team treasury",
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
  "1000",
  "--key",
  "alice",
  "--passphrase-stdin",
  "--same-passphrase",
  "--keys-dir",
  keys,
  ...where,
];
let T = "";
let governanceRule = 1;
let payoutRule = 2;
await step(
  "`treasury create smart` shows its plan and sends nothing without the plan's code; with the code it creates, proves governance, registers the books, leaves no Default rule and extends its own entries' rent to 90 days",
  async () => {
    const before = (await loadClassicAccount(horizon, addr.alice as string)).sequence;
    const plan = await carried([...smartArgs, "--json"], { stdin: [PASS] });
    if (plan.code !== 2)
      throw new Error(`the plan run exited ${plan.code}: ${text(plan).slice(-300)}`);
    if (!/Rules/i.test(plan.stderr) || !/alice/.test(plan.stderr))
      throw new Error("the plan was not printed");
    const after = (await loadClassicAccount(horizon, addr.alice as string)).sequence;
    if (after !== before) throw new Error("the payer's sequence moved: something was sent");
    const code = codeOf(plan);
    const made = await carriedOk([...smartArgs, "--expect", code], { stdin: [PASS] });
    T = made.account as string;
    governanceRule = made.governanceRuleId as number;
    payoutRule = made.payoutRuleId as number;
    if (made.mode !== "full" || !made.complete || !made.safeToFund)
      throw new Error(
        `mode ${made.mode}, complete ${made.complete}, safeToFund ${made.safeToFund}`,
      );
    if (!made.registered) throw new Error("the books were not registered");
    const book = await client.bookStatus(T);
    if (book.kind !== "smart" || !book.atCreation)
      throw new Error(`registration in the pool: ${JSON.stringify(book)}`);
    const steps = made.steps as { step: string; txHash: string | null }[];
    if (!steps.some((s) => s.step === "governance rule authorizes a real call" && s.txHash))
      throw new Error("no transaction proved the governance rule");
    const rules = await rulesOf(T);
    if (rules.some((r) => r.scope.kind === "default" || r.id === 0))
      throw new Error("a Default rule is still on the treasury");
    const gov = rules.find((r) => r.id === governanceRule);
    if (gov?.signers.length !== 3) throw new Error("the governance rule is not the plan's");
    const hashes = steps.map((s) => s.txHash).filter((h): h is string => h !== null);
    const rent = made.rent as { extended: boolean; entries: number; transactions: string[] };
    if (!rent.extended || rent.entries < 5) {
      throw new Error(`the rent was not extended: ${JSON.stringify(rent)}`);
    }
    hashes.push(...rent.transactions);
    await allOnChain(hashes);
    const own = (await carriedOk(["health", T])).entries as {
      address?: string;
      role: string;
      daysLeft?: number;
    }[];
    const mine = own.filter((e) => e.address === T || e.role === "storage");
    if (!mine.some((e) => e.address === T))
      throw new Error("health lists no entry of the treasury");
    const least = Math.min(...mine.map((e) => e.daysLeft ?? 0));
    if (least < 89) throw new Error(`an own entry has only ${least.toFixed(1)} days left`);
    return `plan run exited 2 and left alice's sequence at ${before}; ${T} created, ${rules.length} rules, governance rule ${governanceRule}, payout rule ${payoutRule}, registered; ${rent.entries} own entries extended, the least has ${least.toFixed(1)} days left; ${links(hashes)}`;
  },
);

await step(
  "the pool's books open at zero from a verified creation and prove",
  async () => {
    const r = await carried(["books", T, ...where, "--json"]);
    const st = r.json.statement;
    if (r.code !== 0 || !st?.proven)
      throw new Error(`books exit ${r.code}: ${text(r).slice(-300)}`);
    if (st.opening.kind !== "creation" || st.opening.fromPool)
      throw new Error(`the opening was not shown from the creation: ${JSON.stringify(st.opening)}`);
    const assets = st.assets as AssetStatement[];
    if (assets.some((a) => a.opening !== "0")) throw new Error("an asset does not open at zero");
    if (!addedUp(assets).has("native")) throw new Error("the statement has no XLM line");
    return `opening zero, shown from the creation at ledger ${st.opening.ledger}; ${assets.length} asset(s) add up to the chain's balance`;
  },
  { retry: "read-only" },
);

// The claims pay 6 XLM out of it in all; the rest is headroom.
await setup("fund the treasury with 15 XLM from the helper key", async () => {
  return explorer(await sendNative(root, T, 15n * XLM));
});

await step(
  "one payout goes from `propose` through two approvals to the chain, and the books still prove it",
  async () => {
    const made = await propose(
      T,
      payoutRule,
      [[(payees[0] as Keypair).publicKey(), 2]],
      "alice",
      "first payout",
    );
    const id = made.id as string;
    await approve(id, "bob");
    const two = await approve(id, "carol");
    if (two.status !== "ready") throw new Error(`status ${two.status} after two approvals`);
    const run = await executeAs(id, "alice");
    if (run.status !== "executed") throw new Error(`status ${run.status}`);
    await allOnChain(txsOf(run));
    const b = await carried(["books", T, ...where, "--all", "--json"]);
    const st = b.json.statement;
    if (b.code !== 0 || !st?.proven)
      throw new Error(`books exit ${b.code}: ${text(b).slice(-300)}`);
    const assets = st.assets as AssetStatement[];
    const closing = addedUp(assets).get("native");
    const held = scValToNative(
      await readContract(server, network, TESTNET_READ_SOURCE, C.nativeAsset, "balance", [
        address(T),
      ]),
    ) as bigint;
    if (closing !== 13n * XLM || held !== closing)
      throw new Error(`the books close at ${closing}, the chain holds ${held}, expected 13 XLM`);
    const paid = assets
      .flatMap((a) => a.lines)
      .filter((l) => txsOf(run).includes(l.movement.txHash));
    if (paid.length !== 1 || BigInt(paid[0]?.movement.delta ?? 0) !== -2n * XLM)
      throw new Error(`the books do not show the 2 XLM payout: ${JSON.stringify(paid)}`);
    return `proposal ${shortId(id)} executed, ${links(txsOf(run))}; the books add up to the ${held} stroops the chain holds, the payout among them`;
  },
);

// ------------------------------------------------------------------ govern add signer, with an open proposal

let p1 = "";
await step(
  "`govern add-signer` previews the effect on an open payout, then adds the signer through approvals and execution",
  async () => {
    const open = await propose(
      T,
      payoutRule,
      [[(payees[1] as Keypair).publicKey(), 1]],
      "alice",
      "open during governance",
    );
    p1 = open.id as string;
    await approve(p1, "bob");
    const cmd = ["govern", "add-signer", T, "--signer", "dave"];
    const res = await govern(cmd, { by: "alice", approvers: ["alice", "bob"] });
    const effect = impactOf(res.dry, p1);
    if (!effect) throw new Error("the preview did not list the open proposal");
    if (effect.effect !== "unaffected")
      throw new Error(`effect ${effect.effect}: ${effect.detail}`);
    if (!/^[0-9a-f]{12}$/.test(res.dry.changeId)) throw new Error("no change id");
    const rules = await rulesOf(T);
    const ruleIds = [governanceRule, payoutRule];
    for (const id of ruleIds) {
      const r = rules.find((x) => x.id === id);
      if (!r || !hasSigner(r, addr.dave as string)) throw new Error(`dave is not on rule ${id}`);
    }
    await allOnChain(res.txs);
    return `the preview called proposal ${shortId(p1)} "${effect.effect}" (${effect.detail}); dave is now on rules ${ruleIds.join(" and ")}; ${res.txs.length} chunks ${links(res.txs)}`;
  },
);

await step(
  "the open payout survived the change: a second approval and execution still carry it out",
  async () => {
    const two = await approve(p1, "carol");
    if (two.status !== "ready") throw new Error(`status ${two.status}`);
    const run = await executeAs(p1, "alice");
    if (run.status !== "executed") throw new Error(`status ${run.status}`);
    await allOnChain(txsOf(run));
    const got = await nativeBalance((payees[1] as Keypair).publicKey());
    if (got !== 3n * XLM) throw new Error(`the payee holds ${got} stroops, not its 2 XLM plus 1`);
    return `proposal ${shortId(p1)} executed, the payee received 1 XLM ${links(txsOf(run))}`;
  },
);

// ------------------------------------------------------------------ offboarding with a partly run payout

await step(
  "offboarding: a two-chunk payout runs one chunk, a signer is removed, a new signer's approval finishes it, and carried refuses an approval from the removed signer",
  async () => {
    const made = await propose(
      T,
      payoutRule,
      [
        [(payees[2] as Keypair).publicKey(), 1],
        [(payees[3] as Keypair).publicKey(), 1],
      ],
      "alice",
      "two chunks",
    );
    const p2 = made.id as string;
    if (made.chunkCount !== 2) throw new Error(`${made.chunkCount} chunks`);
    await approve(p2, "bob");
    const ready = await approve(p2, "carol");
    if (ready.status !== "ready") throw new Error(`status ${ready.status}`);
    const first = await executeAs(p2, "alice", ["--next"]);
    if (first.ran !== 1 || first.left !== 1)
      throw new Error(`ran ${first.ran}, left ${first.left}`);
    const chunk1 = (first.chunks as { txHash: string; state: string }[])[0];
    if (chunk1?.state !== "executed") throw new Error("chunk 1 did not run");
    await allOnChain([chunk1.txHash]);

    // The signer who approved leaves.
    const cmd = ["govern", "remove-signer", T, "--signer", "carol"];
    const dry = await carriedOk([...cmd, ...where, "--keys-dir", keys, "--dry-run"]);
    const impact = impactOf(dry, p2);
    if (impact?.effect !== "loses-approvals")
      throw new Error(`the preview said ${impact?.effect}: ${impact?.detail}`);
    const a = as("alice");
    const posted = await carriedOk(
      [...cmd, ...where, ...a.args, "--expect", dry.changeId as string],
      { stdin: a.stdin },
    );
    const gid = posted.id as string;
    await approve(gid, "alice");
    await approve(gid, "bob");
    const removed = await executeAs(gid, "alice");
    if (removed.status !== "executed") throw new Error(`the removal ended ${removed.status}`);
    const rules = await rulesOf(T);
    if (rules.some((r) => hasSigner(r, addr.carol as string)))
      throw new Error("carol is still a signer of a rule");

    const refused = await carriedRefused(
      ["approve", p2, ...where, ...as("carol").args, "--expect", shortId(p2)],
      {
        stdin: [PASS],
      },
    );
    if (!/is not a signer of the rules this proposal uses/.test(refused.message))
      throw new Error(refused.message);
    // Without the new signer the chunk that is left is short of an approval.
    const waiting = await carriedOk(["inspect", p2, ...where]);
    if (waiting.ready !== false) throw new Error("the last chunk is ready before dave approved");

    // The added signer approves the chunk that is left.
    const daved = await approve(p2, "dave");
    if (daved.status !== "partially-executed")
      throw new Error(`status ${daved.status} after dave approved`);
    const look = await carriedOk(["inspect", p2, ...where]);
    if (look.ready !== true) throw new Error("the last chunk is not ready after dave's approval");
    const done = await executeAs(p2, "alice");
    if (done.status !== "executed") throw new Error(`status ${done.status}`);
    const chunks = done.chunks as { txHash: string; state: string }[];
    if (chunks[0]?.txHash !== chunk1.txHash) throw new Error("chunk 1 ran again");
    if (chunks[1]?.state !== "executed" || chunks[1].txHash === chunk1.txHash)
      throw new Error("chunk 2 did not run once");
    await allOnChain(txsOf(done));
    return `the preview said "${impact.effect}": ${impact.detail}; chunk 1 ${explorer(chunk1.txHash)} ran once and chunk 2 ran after dave's approval ${explorer(chunks[1].txHash)}; the removal ${links(txsOf(removed))}; carol refused: ${refused.message.slice(0, 120)}`;
  },
);

// ------------------------------------------------------------------ a rule that ends, set now and renewed later

/** How far ahead the rule's end is set (ledgers of about 5 s), and the least that must be left once it is set. */
const RULE_END_LEDGERS = 40;
const RULE_END_MARGIN = 14;
let expiryAt = 0;
let p3 = "";
let expiryTxs: string[] = [];
await setup(
  "end the payout rule soon and approve a payout under it (the wait runs while the next claims do)",
  async () => {
    // The end is set a short time ahead, about three and a half minutes: the later claims run while it
    // comes. Setting it takes a governance round (about a minute), so the end is read back against
    // the ledger afterwards; if the machine was slow and too little time is left to approve the
    // payout under the rule, the end is set again, further ahead, before anything else happens.
    let res: Awaited<ReturnType<typeof govern>> | undefined;
    for (const ahead of [RULE_END_LEDGERS, RULE_END_LEDGERS * 2]) {
      expiryAt = (await server.getLatestLedger()).sequence + ahead;
      res = await govern(
        ["govern", "expiry", T, "--rule", String(payoutRule), "--until-ledger", String(expiryAt)],
        { by: "alice", approvers: ["alice", "bob"] },
      );
      expiryTxs = [...expiryTxs, ...res.txs];
      if (expiryAt - (await server.getLatestLedger()).sequence >= RULE_END_MARGIN) break;
    }
    if (!res || expiryAt - (await server.getLatestLedger()).sequence < RULE_END_MARGIN)
      throw new Error(
        `the rule's end (ledger ${expiryAt}) came too soon after it was set: this machine or the network is too slow for the short end`,
      );
    const made = await propose(
      T,
      payoutRule,
      [[(payees[4] as Keypair).publicKey(), 1]],
      "alice",
      "held payout",
    );
    p3 = made.id as string;
    await approve(p3, "bob");
    const ready = await approve(p3, "dave");
    if (ready.status !== "ready") throw new Error(`status ${ready.status}`);
    const rule = (await rulesOf(T)).find((r) => r.id === payoutRule);
    if (rule?.validUntil !== expiryAt) throw new Error(`the rule ends at ${rule?.validUntil}`);
    return `rule ${payoutRule} ends at ledger ${expiryAt}; payout ${shortId(p3)} approved ${links(res.txs)}`;
  },
);

// ------------------------------------------------------------------ handover

let H = "";
await step(
  "handover: a creation this machine cannot finish stops with the treasury marked not safe, rule 0 in place and the exact command; the team's approvals then remove rule 0",
  async () => {
    const ext1 = Keypair.random();
    const ext2 = Keypair.random();
    // The first external key is in a second keystore, as another team member's machine would hold it.
    await carriedOk(
      ["key", "import", "ext1", "--key-stdin", "--passphrase-stdin", "--keys-dir", teamKeys],
      { stdin: [ext1.secret(), PASS] },
    );
    const args = [
      "treasury",
      "create",
      "smart",
      "--no-extend",
      "--name",
      "handover treasury",
      "--signer",
      "alice",
      "--signer",
      "bob",
      "--signer",
      `ed25519:${ext1.publicKey()}`,
      "--signer",
      `ed25519:${ext2.publicKey()}`,
      "--governance-threshold",
      "3",
      "--payout-threshold",
      "2",
      "--limit",
      "100",
      "--key",
      "alice",
      "--passphrase-stdin",
      "--same-passphrase",
      "--keys-dir",
      keys,
      ...where,
    ];
    const plan = await carried(args, { stdin: [PASS] });
    if (plan.code !== 2) throw new Error(`the plan run exited ${plan.code}`);
    if (!/HANDOVER/i.test(plan.stderr)) throw new Error("the plan does not say handover");
    const made = await carried([...args, "--expect", codeOf(plan)], { stdin: [PASS] });
    if (made.code !== 0) throw new Error(`create exited ${made.code}: ${text(made).slice(-400)}`);
    const out = text(made);
    const account = /NOT FINISHED: (C[A-Z2-7]{55})/.exec(out)?.[1];
    if (!account) throw new Error(`no account in the output: ${out.slice(-400)}`);
    H = account;
    if (!/NOT SAFE TO FUND/i.test(out))
      throw new Error("it does not say the treasury is not safe to fund");
    if (!out.includes(`carried govern remove-rule ${H} --rule 0 --key NAME`))
      throw new Error("the remove-rule command is not printed");
    if (!/(CRITICAL|ERROR)[^\n]*(rule 0|bootstrap)/i.test(out))
      throw new Error("the linter's finding about rule 0 is not shown");
    const before = await rulesOf(H);
    if (!before.some((r) => r.id === 0)) throw new Error("rule 0 is not on the chain");

    // The team finishes it: three of the four approve, the third from the second keystore.
    const res = await govern(["govern", "remove-rule", H, "--rule", "0"], {
      by: "alice",
      approvers: ["alice", "bob", { name: "ext1", dir: teamKeys }],
    });
    const after = await rulesOf(H);
    if (after.some((r) => r.id === 0 || r.scope.kind === "default"))
      throw new Error("rule 0 is still on the treasury");
    const xr = await carried(["check", H, "--json"]);
    if (
      /default/i.test(JSON.stringify(xr.json.rules ?? [])) &&
      /"kind":"default"/.test(JSON.stringify(xr.json.rules))
    )
      throw new Error("the check still shows a Default rule");
    await allOnChain(res.txs);
    return `created in handover mode (not safe to fund, rule 0 on chain, the command printed); after three approvals rule 0 is gone ${links(res.txs)}`;
  },
);

// ------------------------------------------------------------------ classic treasuries

const ops = addr.ops as string;
let opsTreasuryFunded = "";
await setup(
  "fund the accounts the classic treasuries are made from (8 and 4 XLM, by the helper key)",
  async () => {
    // ops keeps its reserve with four signers (3 XLM) and pays one XLM out; bank only holds its reserve.
    opsTreasuryFunded = await fundAddress(ops, 8);
    const bank = await fundAddress(addr.bank as string, 4);
    return `${explorer(opsTreasuryFunded)} ${explorer(bank)}`;
  },
);

const plainSigner = Keypair.random().publicKey();
await step(
  "`treasury create classic` shows the plan and changes nothing without the code; with it the funded single-key account becomes a 2 of 3 treasury, read back and checked",
  async () => {
    const args = [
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
      "classic ops",
      "--fee",
      "100",
      "--passphrase-stdin",
      "--keys-dir",
      keys,
    ];
    const before = (await loadClassicAccount(horizon, ops)).sequence;
    const plan = await carried([...args, "--json"], { stdin: [PASS] });
    if (plan.code === 0) throw new Error("it ran without a confirmation");
    if (!/--expect/.test(text(plan)))
      throw new Error(`no hint about --expect: ${text(plan).slice(-300)}`);
    if (!/Signers after the change:/.test(plan.stderr) || !/Thresholds: low 2 /.test(plan.stderr))
      throw new Error("the plan was not printed");
    const unchanged = await loadClassicAccount(horizon, ops);
    if (unchanged.sequence !== before || unchanged.signers.filter((s) => s.weight > 0).length !== 1)
      throw new Error("the account changed before it was confirmed");
    const dry = await carriedOk([...args, "--dry-run"], { stdin: [PASS] });
    if (!/^[0-9a-f]{8}$/.test(String(dry.token))) throw new Error("the plan shows no code");
    const made = await carriedOk([...args, "--expect", String(dry.token)], { stdin: [PASS] });
    if (!made.matchesPlan) throw new Error("the account does not read back as planned");
    if (!made.check) throw new Error("no check was printed");
    const after = await loadClassicAccount(horizon, ops);
    const live = after.signers.filter((s) => s.weight > 0);
    if (live.length !== 3 || after.thresholds.medium !== 2 || after.thresholds.high !== 2)
      throw new Error(`${live.length} signers, thresholds ${JSON.stringify(after.thresholds)}`);
    if (live.some((s) => s.weight !== 1 || s.key === ops))
      throw new Error("not three equal signers with the account's own key off");
    await allOnChain([made.transaction as string]);
    return `account ${ops}: signers ${live.length}, low ${after.thresholds.low} medium ${after.thresholds.medium} high ${after.thresholds.high}; the account's own key weight is 0; ${explorer(made.transaction as string)}`;
  },
);

await step(
  "`govern classic` previews that a change ends an open payout, shows the slot-safe variant, then changes the signers through high-threshold approvals",
  async () => {
    const payee = (payees[5] as Keypair).publicKey();
    const open = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        ops,
        "--payee",
        `${payee}:1`,
        ...as("c1").args,
        "--yes",
      ],
      { stdin: [PASS] },
    );
    const id = open.id as string;
    await carriedOk(["approve", id, ...where, ...as("c1").args, "--yes"], { stdin: [PASS] });
    const change = [
      "govern",
      "classic",
      ops,
      "--add-signer",
      `${addr.c3}:1`,
      "--fee",
      "100",
      ...where,
    ];
    const dry = await carriedOk([...change, "--dry-run"]);
    const killed = impactOf(dry, id);
    if (killed?.effect !== "killed-by-sequence")
      throw new Error(`the default slot said ${killed?.effect}: ${killed?.detail}`);
    const safe = await carriedOk([...change, "--after-open", "--dry-run"]);
    const items = (safe.impact ?? []) as { effect: string }[];
    if (items.some((i) => i.effect === "killed-by-sequence") || (safe.kills ?? []).length !== 0)
      throw new Error("the --after-open variant still kills a proposal");
    // The payout is carried out first, so the real change ends nothing.
    const second = await carriedOk(["approve", id, ...where, ...as("c2").args, "--yes"], {
      stdin: [PASS],
    });
    if (second.status !== "ready") throw new Error(`status ${second.status}`);
    const paid = await carriedOk(
      ["execute", id, ...where, "--key-stdin", "--expect", shortId(id)],
      {
        stdin: [root.secret()],
      },
    );
    if (paid.status !== "executed") throw new Error(`the payout ended ${paid.status}`);
    const fresh = await carriedOk([...change, "--dry-run"]);
    if ((fresh.kills ?? []).length !== 0) throw new Error("the change still kills something");
    const posted = await carriedOk(
      [...change, ...as("c1").args, "--expect", fresh.changeId as string],
      {
        stdin: [PASS],
      },
    );
    const gid = posted.id as string;
    for (const who of ["c1", "c2"]) {
      await carriedOk(["approve", gid, ...where, ...as(who).args, "--expect", shortId(gid)], {
        stdin: [PASS],
      });
    }
    const ran = await carriedOk(
      ["execute", gid, ...where, "--key-stdin", "--expect", shortId(gid)],
      {
        stdin: [root.secret()],
      },
    );
    if (ran.status !== "executed") throw new Error(`the change ended ${ran.status}`);
    const after = await loadClassicAccount(horizon, ops);
    if (!after.signers.some((s) => s.key === addr.c3 && s.weight === 1))
      throw new Error("the new signer is not on the account");
    const txs = txsOf(paid).concat(txsOf(ran));
    await allOnChain(txs);
    return `default slot: ${killed.effect} (${killed.detail}); --after-open kills none; the payout executed, then the change added c3 (${after.signers.filter((s) => s.weight > 0).length} signers now) ${links(txs)}`;
  },
);

await step(
  "a classic change that would make every key needed is critical: --expect and --yes are both refused and nothing is posted",
  async () => {
    const change = ["govern", "classic", ops, "--high", "4", "--fee", "100", ...where];
    const dry = await carriedOk([...change, "--dry-run"]);
    if (dry.critical !== true) throw new Error("the preview does not call it critical");
    const before = await loadClassicAccount(horizon, ops);
    const live = before.signers.filter((s) => s.weight > 0);
    if (live.length !== 4 || live.some((s) => s.weight !== 1))
      throw new Error("a high threshold of 4 would not make every key needed here");
    const posted = await inPool(ops);
    const a = as("c1");
    const withExpect = await carriedRefused(
      [...change, ...a.args, "--expect", dry.changeId as string],
      {
        stdin: a.stdin,
      },
    );
    const withYes = await carriedRefused([...change, ...a.args, "--yes"], { stdin: a.stdin });
    for (const r of [withExpect, withYes])
      if (
        !/one key from loss \([^)]*\), so neither --yes nor --expect is accepted/.test(r.message) ||
        !/Nothing was created/.test(r.message)
      )
        throw new Error(r.message);
    if ((await inPool(ops)) !== posted) throw new Error("the pool holds a new proposal");
    const after = await loadClassicAccount(horizon, ops);
    if (JSON.stringify(after) !== JSON.stringify(before))
      throw new Error("the account changed on the chain");
    return `refused with --expect: ${withExpect.message.slice(0, 110)}; refused with --yes: ${withYes.message.slice(0, 80)}`;
  },
);

// ------------------------------------------------------------------ the bridge, lite

await step(
  "bridge lite: a classic 2 of 3 account is read by the carry-over report, becomes one member of a new smart treasury, carried refuses a payout approval with one of its keys, and two keys carry the payout out",
  async () => {
    const bank = addr.bank as string;
    const bankArgs = [
      "treasury",
      "create",
      "classic",
      "--key",
      "bank",
      "--signer",
      "m1",
      "--signer",
      "m2",
      "--signer",
      "m3",
      "--medium",
      "2",
      "--fee",
      "100",
      "--passphrase-stdin",
      "--keys-dir",
      keys,
    ];
    const bankPlan = await carriedOk([...bankArgs, "--dry-run"], { stdin: [PASS] });
    const classic = await carriedOk([...bankArgs, "--expect", String(bankPlan.token)], {
      stdin: [PASS],
    });
    const report = await carriedOk(["treasury", "carryover", bank]);
    const names = (report.report.cannotCarry as { item: string }[]).map((c) => c.item);
    for (const want of [
      "transaction history",
      "open offers",
      "trustlines",
      "data entries",
      "sponsorships",
      "claimable balances",
      "account flags",
      "home domain",
    ])
      if (!names.includes(want)) throw new Error(`the report does not name ${want}`);
    if (report.member.appliedThreshold !== 2 || !report.member.reachable)
      throw new Error("the member plan is wrong");
    const stays = (report.report.stays as string[]).join(" ");
    if (!/member container/.test(stays))
      throw new Error("the report does not say the account stays");

    const ext = Keypair.random().publicKey();
    const args = [
      "treasury",
      "create",
      "smart",
      "--no-extend",
      "--name",
      "bridge treasury",
      "--signer",
      "alice",
      "--signer",
      `ed25519:${ext}`,
      "--signer-classic",
      bank,
      "--member-key",
      "m1",
      "--member-key",
      "m2",
      "--governance-threshold",
      "2",
      "--payout-threshold",
      "2",
      "--limit",
      "100",
      "--key",
      "alice",
      "--passphrase-stdin",
      "--same-passphrase",
      "--keys-dir",
      keys,
      ...where,
    ];
    const plan = await carried([...args, "--json"], { stdin: [PASS] });
    if (plan.code !== 2)
      throw new Error(`the plan run exited ${plan.code}: ${text(plan).slice(-300)}`);
    if (!plan.stderr.includes(bank)) throw new Error("the plan does not show the classic member");
    const made = await carriedOk([...args, "--expect", codeOf(plan)], { stdin: [PASS] });
    if (made.mode !== "full" || !made.complete)
      throw new Error(`mode ${made.mode}, complete ${made.complete}`);
    const B = made.account as string;
    const rule = made.payoutRuleId as number;
    const member = await loadClassicAccount(horizon, bank);
    if (member.signers.filter((s) => s.weight === 1).length !== 3 || member.thresholds.medium !== 2)
      throw new Error("the member is not a 2 of 3 account on the chain");
    const on = (await rulesOf(B)).find((r) => r.id === rule)?.signers ?? [];
    if (on.length !== 3 || !on.some((s) => s.kind === "delegated" && s.address === bank))
      throw new Error("the classic account is not one member of the payout rule on the chain");
    await sendNative(root, B, 3n * XLM);

    const proposed = await propose(
      B,
      rule,
      [[(payees[6] as Keypair).publicKey(), 1]],
      "alice",
      "bridge payout",
    );
    const id = proposed.id as string;
    await approve(id, "alice");
    // One key of the member is refused from the chain, before anything is signed.
    const one = await carriedRefused(
      [
        "approve",
        id,
        ...where,
        "--as-member",
        bank,
        "--member-key",
        "m1",
        "--passphrase-stdin",
        "--keys-dir",
        keys,
        "--yes",
      ],
      { stdin: [PASS] },
    );
    if (
      !/below the medium threshold of 2/.test(one.message) ||
      !/Nothing was signed/.test(one.message)
    )
      throw new Error(one.message);
    const two = await carriedOk(
      [
        "approve",
        id,
        ...where,
        "--as-member",
        bank,
        "--member-key",
        "m1",
        "--member-key",
        "m2",
        "--passphrase-stdin",
        "--same-passphrase",
        "--keys-dir",
        keys,
        "--yes",
      ],
      { stdin: [PASS] },
    );
    if (two.status !== "ready") throw new Error(`status ${two.status} after the member approved`);
    const run = await executeAs(id, "alice");
    if (run.status !== "executed") throw new Error(`status ${run.status}`);
    await allOnChain(txsOf(run));
    return `the report names ${names.length} things that do not carry over and says the account stays the member container; smart treasury ${B} made with the member; one key refused (${one.message.slice(0, 110)}); two keys approved and the payout executed ${links(txsOf(run))}; classic creation ${explorer(classic.transaction as string)}`;
  },
);

// ------------------------------------------------------------------ the rule renewal that revives a held payout

await step(
  "a rule's end holds an approved payout; renewing the rule (with a preview that says RELEASED) lets the held payout run",
  async () => {
    await waitForLedgerPast(expiryAt + 1);
    const view = await carried(["inspect", p3, ...where]);
    if (!/Checked against the chain now: not ready\./.test(view.stdout))
      throw new Error(`inspect does not show it waiting: ${view.stdout.slice(-500)}`);
    const refused = await carriedRefused(
      ["execute", p3, ...where, ...as("alice").args, "--expect", shortId(p3), "--next"],
      {
        stdin: [PASS],
      },
    );
    const hold = new RegExp(`Held: rule ${payoutRule} "[^"]*" expired at ledger ${expiryAt}\\.`);
    if (!hold.test(refused.message)) throw new Error(refused.message);
    // The inspect screen gives the same reason, in the same words, as the refusal to execute.
    const heldText = /Held: rule .*? lifts the hold\./.exec(refused.message)?.[0];
    if (!hold.test(view.stdout) || !heldText || !view.stdout.includes(heldText))
      throw new Error(`inspect does not give the reason execute gives: ${view.stdout.slice(-600)}`);
    const renew = ["govern", "expiry", T, "--rule", String(payoutRule), "--none"];
    const text1 = await carried([...renew, ...where, "--dry-run"]);
    if (!/RELEASED/.test(text(text1)))
      throw new Error(`the preview has no RELEASED line: ${text(text1).slice(-600)}`);
    const dry = await carriedOk([...renew, ...where, "--dry-run"]);
    const effect = impactOf(dry, p3);
    if (effect?.effect !== "released") throw new Error(`effect ${effect?.effect}`);
    const res = await govern(renew, { by: "alice", approvers: ["alice", "bob"] });
    if ((await rulesOf(T)).find((r) => r.id === payoutRule)?.validUntil !== null)
      throw new Error("the rule still has an end on the chain");
    const run = await executeAs(p3, "alice");
    if (run.status !== "executed") throw new Error(`the held payout ended ${run.status}`);
    await allOnChain([...res.txs, ...txsOf(run)]);
    return `held (${refused.message.slice(0, 100)}); the preview said "${effect.effect}"; renewed ${links(res.txs)}; the payout then executed ${links(txsOf(run))}; the end was set ${links(expiryTxs)}`;
  },
);

stopPools();
scratch.remove();
finish("create and govern");
