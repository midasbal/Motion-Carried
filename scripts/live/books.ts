import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  TESTNET_CONTRACTS as C,
  checkSimulatedBalances,
  createHorizon,
  DEFAULT_TESTNET_SECOND_RPC,
  digestOf,
  ed25519Signer,
  jsonRpc,
  loadClassicAccount,
  PoolClient,
  readSmartBalances,
  readSmartState,
  registerOnCreation,
  scanTreasuryEvents,
  setupSafeTreasury,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  nativeToScVal,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { carried, carriedOk, keystoreAs, LIVE_PASSPHRASE } from "./carried-driver.js";
import { settleBooks, startPool, stopPools } from "./localpool.js";
import { scratchDir } from "./scratch.js";
import { submitClassic } from "./submit.js";
import {
  allOnChain,
  ed25519Approver,
  explorer,
  finish,
  funded,
  nativeBalance,
  network,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * Books, end to end through the real `carried` program and a real pool: a smart treasury registered
 * at creation and a classic one, payouts through proposals, a payment made outside the product (marked only "no proposal found"),
 * incoming money and dust, then statements whose proof holds against the chain, approvers recovered
 * from the transactions, lines linked to their proposals, a CSV, and an audit pack that
 * `carried audit verify` re-checks and that refuses an edited copy.
 */
const scratch = scratchDir("books");
const keys = scratch.path("keys");
const payeesDir = scratch.path("payees");
const PASS = LIVE_PASSPHRASE;
const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const book = ["--payees-dir", payeesDir];
const as = keystoreAs(keys);
const horizon = createHorizon(network);
const client = new PoolClient({ baseUrl: pool.url, chain: false });

const signers: Record<string, Keypair> = {
  ann: Keypair.random(),
  ben: Keypair.random(),
  cai: Keypair.random(),
};
for (const [name, kp] of Object.entries(signers)) {
  await carriedOk(
    ["key", "import", name, "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
    { stdin: [kp.secret(), PASS] },
  );
}

const csvOf = (name: string, rows: string[]): string => {
  const file = scratch.path(`${name}.csv`);
  writeFileSync(file, `address,amount,asset,memo\n${rows.join("\n")}\n`);
  return file;
};

// biome-ignore lint/suspicious/noExplicitAny: a parsed statement under test
type St = any;
const assetOf = (st: St, key: string): St => st.assets.find((a: St) => a.asset === key);
const outgoing = (st: St): St[] =>
  st.assets.flatMap((a: St) =>
    a.lines.filter((l: St) => BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee"),
  );

/** The XLM balance of a contract as this check reads it from one RPC, in stroops. */
async function xlmOnChain(url: string, treasury: string): Promise<bigint> {
  const read = await readSmartBalances(jsonRpc(url), network.passphrase, treasury, ["native"]);
  const b = read.balances[0];
  if (!b || b.error) throw new Error(`no balance from ${url}: ${b?.error}`);
  return BigInt(b.balance);
}

/** The XLM opening plus every line, added up here, must be the closing figure and the chain's balance. */
function addsUp(st: St, chain: bigint): St {
  const xlm = assetOf(st, "native");
  const sum = (xlm.lines as St[]).reduce(
    (n, l) => n + BigInt(l.movement.delta),
    BigInt(xlm.opening),
  );
  if (sum !== chain || BigInt(xlm.closing) !== sum) {
    throw new Error(
      `opening ${xlm.opening} and ${xlm.lines.length} movements make ${sum}, the statement closes at ${xlm.closing}, the chain holds ${chain}; ${st.notes.join(" | ")}`,
    );
  }
  return xlm;
}

/** The opening is the creation, with nothing in it. */
function opensAtZero(st: St): void {
  if (st.opening.kind !== "creation" || assetOf(st, "native").opening !== "0") {
    throw new Error(`opening ${JSON.stringify(st.opening)} ${st.notes.join(" | ")}`);
  }
}

// ------------------------------------------------------------------ smart treasury, registered at creation

const funder = await funded("standard");
const payer = await funded();
const dustSmart = await funded("small");
const smartRecipients = [Keypair.random(), Keypair.random(), Keypair.random()];
let smart = "";
let startLedger = 0;
let payoutRule = 0;
let deployTx = "";
/** A real transaction of the smart treasury's setup that is not the one that created it. */
let notCreationTx = "";
const smartTxs: string[] = [];

await step(
  "a smart treasury is registered with its creation transaction, which the pool reads from the chain, so the books open at zero from the creation ledger",
  async () => {
    const keyList = Object.values(signers);
    const r = await setupSafeTreasury(server, network, {
      template: {
        signers: keyList.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
        tokens: [{ contract: C.nativeAsset, label: "XLM", limit: 100n * XLM }],
      },
      deployer: funder,
      approve: ed25519Approver(keyList, C.ed25519Verifier, 3),
      onDeployed: registerOnCreation(client),
    });
    smart = r.account;
    startLedger = r.startLedger;
    const registered = r.steps.some((s) => /registered the treasury for books/.test(s.step));
    const status = await client.bookStatus(smart);
    deployTx = r.steps.find((s) => /deploy account/.test(s.step))?.txHash ?? "";
    if (
      !registered ||
      status.kind !== "smart" ||
      !status.atCreation ||
      status.creationTx !== deployTx ||
      status.fromLedger <= startLedger
    ) {
      throw new Error(`registration: ${JSON.stringify(status)} deploy ${deployTx}`);
    }
    notCreationTx = r.steps.find((s) => s.txHash && s.txHash !== deployTx)?.txHash ?? "";
    const made = await server.getTransaction(deployTx);
    if (made.status !== "SUCCESS" || made.ledger !== status.fromLedger) {
      throw new Error(`the books start at ${status.fromLedger}, not where the deploy closed`);
    }
    const shown = (await (
      await fetch(`${pool.url}/v1/treasuries/${smart}/statement`)
    ).json()) as St;
    if (
      shown.opening?.kind !== "creation" ||
      shown.opening.ledger !== made.ledger - 1 ||
      Object.values(shown.opening.balances).some((v) => v !== "0")
    ) {
      throw new Error(`the books do not open at zero: ${JSON.stringify(shown.opening)}`);
    }
    const state = await readSmartState(
      server,
      network,
      smart,
      TESTNET_READ_SOURCE,
      TESTNET_POLICIES,
      {},
    );
    payoutRule = (state.rules.find((x) => x.name === "payout XLM") as { id: number }).id;
    const deploy = r.steps.find((s) => /deploy account/.test(s.step))?.txHash ?? "";
    return `treasury ${smart}, books from its creation ledger ${status.fromLedger} (read from the deploy transaction), opening at zero; ${explorer(deploy)}`;
  },
);

const post = (base: string, body: unknown): Promise<Response> =>
  fetch(`${base}/v1/treasuries`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

await step(
  "a stranger cannot rewrite a registered treasury's start or claim an opening for it, and a creation hash that is not a creation is refused",
  async () => {
    const before = await client.bookStatus(smart);
    // The attack to refuse: widen the books to ledger 0 and claim the treasury was created there.
    const attack = await post(pool.url, { treasury: smart, fromLedger: 0, atCreation: true });
    const body = (await attack.json()) as { error?: { code?: string } };
    if (attack.status !== 401 || body.error?.code !== "proof_required") {
      throw new Error(`${attack.status} ${JSON.stringify(body)}`);
    }
    // A real transaction that is not this treasury's creation does not pass as one.
    const notCreation = await post(pool.url, { treasury: smart, creationTx: notCreationTx });
    const why = ((await notCreation.json()) as { error?: { message?: string } }).error?.message;
    if (notCreation.status !== 422 || !/does not deploy a contract/.test(why ?? "")) {
      throw new Error(`another transaction as the creation: ${notCreation.status} ${why}`);
    }
    const after = await client.bookStatus(smart);
    // Indexing moves on between the two reads (throughLedger, lastSyncAt); the registration must not.
    const registration = (b: typeof before) =>
      JSON.stringify([
        b.fromLedger,
        b.atCreation,
        b.creationTx,
        b.registeredAt,
        b.startsAtCreation,
      ]);
    if (registration(after) !== registration(before)) throw new Error("the registration changed");
    return `a stranger's request to start at ledger 0 and open at creation: HTTP ${attack.status} ${body.error?.code}; a call to the treasury passed as the creation: HTTP ${notCreation.status} "${why}"; the registration is unchanged (from ledger ${after.fromLedger}, creation ${after.creationTx?.slice(0, 12)})`;
  },
);

await setup("incoming money and dust reach the smart treasury", async () => {
  const fund = await sendNative(funder, smart, 40n * XLM);
  const dust = await sendNative(dustSmart, smart, 1n);
  smartTxs.push(fund, dust);
  return `40 XLM from ${funder.publicKey().slice(0, 6)}... ${explorer(fund)}; one stroop of dust from ${dustSmart.publicKey().slice(0, 6)}... ${explorer(dust)}`;
});

async function payoutSmart(
  poolUrl: string,
  rows: string[],
  label: string,
  executor: Keypair,
): Promise<{ id: string; hashes: string[]; number: number }> {
  const w = ["--pool", poolUrl];
  const file = csvOf(label, rows);
  const ann = as("ann");
  const made = await carriedOk(
    [
      "propose",
      "smart",
      ...w,
      "--treasury",
      smart,
      "--rule",
      String(payoutRule),
      "--payees-file",
      file,
      ...book,
      "--label",
      label,
      ...ann.args,
      "--yes",
    ],
    { stdin: ann.stdin },
  );
  const id = made.id as string;
  for (const k of ["ben", "cai"]) {
    const a = as(k);
    await carriedOk(["approve", id, ...w, ...a.args, "--yes"], { stdin: a.stdin });
  }
  const run = await carriedOk(["execute", id, ...w, "--key-stdin", "--expect", id.slice(0, 12)], {
    stdin: [executor.secret()],
  });
  if (run.status !== "executed") throw new Error(`status ${run.status}`);
  const hashes = (run.chunks as { txHash: string }[]).map((c) => c.txHash);
  await allOnChain(hashes);
  const view = await new PoolClient({ baseUrl: poolUrl, chain: false }).fetch(id);
  return { id, hashes, number: view.number ?? 0 };
}

const first = { id: "", hashes: [] as string[], number: 0 };
const second = { id: "", hashes: [] as string[], number: 0 };
await step("two payouts through proposals are executed on the smart treasury", async () => {
  Object.assign(
    first,
    await payoutSmart(
      pool.url,
      [`${smartRecipients[0]?.publicKey()},2,,`, `${smartRecipients[1]?.publicKey()},3,,`],
      "payroll one",
      payer,
    ),
  );
  Object.assign(
    second,
    await payoutSmart(pool.url, [`${smartRecipients[2]?.publicKey()},4,,`], "payroll two", payer),
  );
  smartTxs.push(...first.hashes, ...second.hashes);
  return `proposal ${first.id.slice(0, 12)} (#${first.number}) ${first.hashes.map(explorer).join(" ")}; proposal ${second.id.slice(0, 12)} (#${second.number}) ${second.hashes.map(explorer).join(" ")}`;
});

let smartStatement: St;
await step(
  "the smart treasury's XLM books prove themselves: opening at zero plus every XLM movement equals the balance read from the chain",
  async () => {
    await settleBooks(pool.url, smart);
    const r = await carriedOk(["books", smart, ...where, "--all"]);
    smartStatement = r.statement;
    opensAtZero(smartStatement);
    // Nothing moves the treasury between the statement and this read.
    const xlm = addsUp(smartStatement, await xlmOnChain(network.rpcUrl as string, smart));
    if (!smartStatement.proven || xlm.proof.status !== "holds") {
      throw new Error(`${JSON.stringify(xlm.proof)} ${smartStatement.notes.join(" | ")}`);
    }
    const seen = new Set((xlm.lines as St[]).map((l) => l.movement.txHash));
    const absent = smartTxs.filter((h) => !seen.has(h));
    if (smartTxs.length < 4 || absent.length > 0) {
      throw new Error(`transactions not in the books: ${absent.join(", ") || smartTxs.length}`);
    }
    const into = xlm.lines.filter((l: St) => BigInt(l.movement.delta) > 0n).length;
    return `ledger ${xlm.proof.chain.ledger}: opening 0, ${xlm.lines.length} movements (${into} in, ${outgoing(smartStatement).length} out), closing ${xlm.closing}, added up here, equals the balance read from the chain; ${smartTxs.slice(0, 3).map(explorer).join(" ")}`;
  },
  { retry: "read-only" },
);

await step(
  "every payment is linked to its proposal by transaction hash, with its number, and its approvers are recovered from the transaction",
  async () => {
    const out = outgoing(smartStatement);
    if (out.length !== 3) {
      const seen = out.map(
        (l: St) =>
          `${l.movement.kind} ${l.movement.delta} to ${String(l.movement.counterparty).slice(0, 8)} in ${String(l.movement.txHash).slice(0, 10)}`,
      );
      throw new Error(`expected 3 payments out, saw ${out.length}: ${seen.join("; ")}`);
    }
    for (const l of out) {
      const link = l.proposal;
      if (!link || ![first.id, second.id].includes(link.id))
        throw new Error(`unlinked: ${JSON.stringify(l.movement)}`);
      const linked = link.id === first.id ? first : second;
      if (link.number !== linked.number)
        throw new Error(`number ${link.number}, wanted ${linked.number}`);
      if (!linked.hashes.includes(l.movement.txHash))
        throw new Error(`${l.movement.txHash} is not a transaction of proposal ${link.id}`);
      // ben and cai approved; ann proposed and did not approve.
      const who = (l.approvers ?? []).map((a: St) => a.signer).sort();
      const approved = [signers.ben?.publicKey(), signers.cai?.publicKey()].sort();
      if (JSON.stringify(who) !== JSON.stringify(approved)) {
        throw new Error(`approvers ${JSON.stringify(l.approvers)}`);
      }
    }
    const incoming = assetOf(smartStatement, "native").lines.filter(
      (l: St) => BigInt(l.movement.delta) > 0n,
    );
    if (incoming.some((l: St) => l.proposal || l.approvers))
      throw new Error("incoming money was linked");
    const sample = out[0];
    return `3 payments: #${first.number} and #${second.number}; approvers of the first: ${(sample.approvers as St[]).map((a) => `${a.signer.slice(0, 6)}...`).join(", ")} (the two who approved); ${first.hashes.map(explorer).join(" ")}`;
  },
);

await step(
  "dust is shown in its own bucket, counted in the received total and the closing arithmetic, and its sender is named",
  async () => {
    const xlm = assetOf(smartStatement, "native");
    if (
      xlm.dust.count !== 1 ||
      xlm.dust.total !== "1" ||
      xlm.dust.senders[0]?.address !== dustSmart.publicKey()
    ) {
      throw new Error(JSON.stringify(xlm.dust));
    }
    const flagged = xlm.lines.filter((l: St) => l.dust);
    const incoming = (xlm.lines as St[])
      .map((l) => BigInt(l.movement.delta))
      .filter((d) => d > 0n)
      .reduce((n, d) => n + d, 0n);
    if (flagged.length !== 1 || flagged[0].movement.delta !== "1")
      throw new Error(`flagged lines: ${JSON.stringify(flagged)}`);
    if (BigInt(xlm.totals.received) !== incoming)
      throw new Error(`received ${xlm.totals.received}, the lines make ${incoming}`);
    addsUp(smartStatement, BigInt(xlm.closing));
    return `1 transfer of 1 stroop from ${dustSmart.publicKey()}, flagged on its line and inside the closing balance ${xlm.closing}; ${smartTxs[1] ? explorer(smartTxs[1]) : ""}`;
  },
);

await step(
  "a second, separately run RPC returned the same movements and the same balance",
  async () => {
    const xlm = assetOf(smartStatement, "native");
    const lines = (smartStatement.assets as St[]).flatMap((a) => a.lines as St[]);
    const last = Math.max(...lines.map((l) => l.movement.ledger));
    const scan = await scanTreasuryEvents(
      jsonRpc(DEFAULT_TESTNET_SECOND_RPC),
      smart,
      network.passphrase,
      startLedger,
    );
    if (scan.gaps.length > 0 || scan.throughLedger < last) {
      throw new Error(
        `the second RPC read through ${scan.throughLedger} of ${last}, gaps ${JSON.stringify(scan.gaps)}`,
      );
    }
    const mine = lines.map((l) => `${l.movement.id} ${l.movement.delta}`).sort();
    const theirs = scan.movements
      .filter((m) => m.ledger <= xlm.proof.chain.ledger)
      .map((m) => `${m.id} ${m.delta}`)
      .sort();
    if (mine.length === 0 || JSON.stringify(mine) !== JSON.stringify(theirs)) {
      throw new Error(`the statement has ${mine.join("; ")}; the second RPC ${theirs.join("; ")}`);
    }
    const balance = await xlmOnChain(DEFAULT_TESTNET_SECOND_RPC, smart);
    if (balance !== BigInt(xlm.closing))
      throw new Error(`the second RPC holds ${balance}, the statement closes at ${xlm.closing}`);
    const s = await client.bookStatus(smart);
    const c = s.crossChecks.find((x) => x.id === "second-rpc");
    if (!c?.ok) throw new Error(c ? c.text : "no second RPC check was recorded");
    // The product's own check compares amounts and the closing balance too, not the ids alone.
    if (
      !/with the same amounts/.test(c.text) ||
      !/the same closing balance of \d+ assets? at ledger/.test(c.text)
    )
      throw new Error(`the pool's check did not compare amounts and the balance: ${c.text}`);
    return `${DEFAULT_TESTNET_SECOND_RPC}: the same ${theirs.length} movements by id and amount and the same balance ${balance}; the pool recorded: ${c.text}`;
  },
  { retry: "read-only" },
);

await step("the statement exports as CSV with the stable columns", async () => {
  const out = scratch.path("smart.csv");
  await carriedOk(["books", "export", smart, ...where, "--out", out]);
  const lines = readFileSync(out, "utf8").trim().split("\n");
  // Written out here: a column renamed or moved in the product must fail.
  const columns =
    "date_utc,ledger,transaction,asset,kind,received,sent,balance_after,counterparty,muxed_id,dust,proposal_number,proposal_id,approvers,approvers_raw,note";
  if (lines[0] !== columns) throw new Error(`header: ${lines[0]}`);
  const total = (smartStatement.assets as St[]).reduce((n, a) => n + a.lines.length, 0);
  if (lines.length - 1 !== total) throw new Error(`${lines.length - 1} rows, ${total} movements`);
  // Approvers are named as the proposal page names them, and the raw identity has its own column.
  const named = lines.slice(1).filter((l) => /G[A-Z2-7]{5}\.\.\.[A-Z2-7]{4}/.test(l));
  const raw = lines.slice(1).filter((l) => /,G[A-Z2-7]{55}(?: |,|$)/.test(l));
  if (named.length > 0 && raw.length === 0)
    throw new Error("rows name approvers but no raw approver column holds a whole address");
  return `${total} rows under the columns ${columns}; ${named.length} rows name an approver by its short form`;
});

let smartPack = "";
await step(
  "an audit pack is written and carried audit verify re-checks it against the chain",
  async () => {
    smartPack = scratch.path("smart-audit.json");
    await carriedOk(["audit", "pack", smart, ...where, "--out", smartPack]);
    const r = await carriedOk(["audit", "verify", smartPack]);
    if (!r.ok) throw new Error(JSON.stringify(r.checks));
    const held = (r.checks as St[]).filter((c) => c.status === "holds").map((c) => c.id);
    const cannot = (r.checks as St[]).filter((c) => c.status === "cannot-check").map((c) => c.id);
    if (
      ![
        "pack-unchanged",
        "arithmetic",
        "proposals",
        "opening",
        "movements",
        "balance-now",
        "approvers",
        "links",
      ].every((id) => held.includes(id))
    ) {
      throw new Error(
        `held ${held.join(",")}; cannot ${cannot.join(",")}: ${JSON.stringify(r.checks)}`,
      );
    }
    return `holds: ${held.join(", ")}${cannot.length > 0 ? `; cannot check: ${cannot.join(", ")}` : ""}; ${first.hashes.map(explorer).join(" ")}`;
  },
);

await step("an edited audit pack is refused", async () => {
  const pack = JSON.parse(readFileSync(smartPack, "utf8"));
  const line = pack.statement.assets[0].lines.find((l: St) => BigInt(l.movement.delta) < 0n);
  line.movement.delta = String(BigInt(line.movement.delta) + 1n);
  const edited = scratch.path("smart-audit-edited.json");
  writeFileSync(edited, JSON.stringify(pack));
  const r = await carried(["audit", "verify", edited, "--json"]);
  const failed =
    (r.json.checks as St[] | undefined)?.filter((c) => c.status === "failed").map((c) => c.id) ??
    [];
  if (r.code !== 1 || !failed.includes("pack-unchanged") || !failed.includes("arithmetic")) {
    throw new Error(`exit ${r.code}, failed: ${failed.join(",")}`);
  }
  return `one amount changed by one stroop: exit ${r.code}, failed checks: ${failed.join(", ")}`;
});

// ------------------------------------------------------------------ late registration and a stated checkpoint

const pool2dir = scratch.path("pool-2");
mkdirSync(pool2dir);
const pool2 = await startPool(pool2dir);
const where2 = ["--pool", pool2.url];
let checkpointFile = "";
await step(
  "a treasury registered after it was created is not proved from zero: it asks for a stated checkpoint and says nothing before it is proved",
  async () => {
    const reg = await carriedOk(["treasury", "register", smart, ...where2]);
    if (reg.status.atCreation) throw new Error("registered as created at that ledger");
    await fetch(`${pool2.url}/v1/treasuries/${smart}/statement`);
    await new Promise((r) => setTimeout(r, 1500));
    const r = await carried(["books", smart, ...where2, "--json"]);
    const st = r.json.statement as St;
    const asks = /opening balance is not known.*State the balances at a ledger \(a checkpoint\)/;
    const note = (st?.notes as string[] | undefined)?.find((n) => asks.test(n));
    // This book was read through a pool, so the gap may name the pool; the verdict is never a mismatch.
    const gap = (st?.coverage?.gaps as { reason: string }[] | undefined)?.find((g) =>
      /creation was not shown to the pool/.test(g.reason),
    );
    const verdicts =
      (st?.assets as { proof: { status: string; text: string } }[] | undefined) ?? [];
    const wording = verdicts.find((a) => a.proof.status === "unproven");
    if (
      r.code !== 3 ||
      st.proven ||
      st.opening.kind !== "unknown" ||
      !note ||
      !gap ||
      !wording ||
      !/cannot be proved because the history is incomplete/.test(wording.proof.text) ||
      verdicts.some((a) => a.proof.status === "mismatch")
    ) {
      throw new Error(`exit ${r.code} proven ${st?.proven} opening ${st?.opening.kind}`);
    }
    return `exit ${r.code}, not proven: ${note} The gap says "${gap.reason}"; the verdict says "${wording.proof.text.slice(0, 90)}..."`;
  },
);

await step(
  "with a checkpoint, only what happened after it is proved, and the statement says so",
  async () => {
    checkpointFile = scratch.path("checkpoint.json");
    const cp = await carriedOk(["books", "checkpoint", smart, ...where2, "--out", checkpointFile]);
    const third = await payoutSmart(
      pool2.url,
      [`${Keypair.random().publicKey()},1,,`],
      "after the checkpoint",
      payer,
    );
    await fetch(`${pool2.url}/v1/treasuries/${smart}/statement`);
    await new Promise((r) => setTimeout(r, 1500));
    const r = await carriedOk([
      "books",
      smart,
      ...where2,
      "--opening-file",
      checkpointFile,
      "--all",
    ]);
    const st = r.statement as St;
    const stated = JSON.parse(readFileSync(checkpointFile, "utf8"));
    const xlm = addsUp(st, await xlmOnChain(network.rpcUrl as string, smart));
    if (!st.proven || st.opening.kind !== "stated" || xlm.lines.length < 1) {
      throw new Error(`${JSON.stringify(xlm.proof)}; ${st.notes.join(" | ")}`);
    }
    const early = (xlm.lines as St[]).filter((l) => l.movement.ledger <= stated.ledger);
    if (
      st.opening.ledger !== stated.ledger ||
      xlm.opening !== stated.balances.native ||
      early.length > 0
    ) {
      throw new Error(
        `checkpoint ${JSON.stringify(stated)}, opening ${JSON.stringify(st.opening)}, ${early.length} lines from before it`,
      );
    }
    if (!(st.notes as string[]).some((n) => /Nothing before that ledger is proven/.test(n)))
      throw new Error("the limit was not stated");
    const out = outgoing(st);
    if (out.length !== 1 || out[0].proposal?.id !== third.id)
      throw new Error("the payment after the checkpoint is not linked");
    return `checkpoint at ledger ${cp.ledger}; proposal ${third.id.slice(0, 12)}: ${xlm.lines.length} movement after it, proof holds, linked to the proposal; ${third.hashes.map(explorer).join(" ")}`;
  },
);

await step(
  "adding the creation transaction to a book registered late gives it a verified opening, and its statement proves from zero without a checkpoint",
  async () => {
    // A bogus claim first: a stranger's atCreation with no transaction changes nothing. Every
    // accepted registration is answered alike, so the book itself is read.
    await post(pool2.url, { treasury: smart, atCreation: true });
    const claimed = await new PoolClient({ baseUrl: pool2.url, chain: false }).bookStatus(smart);
    if (claimed.atCreation) throw new Error("an opening was granted on word");
    const reg = await carriedOk([
      "treasury",
      "register",
      smart,
      "--creation-tx",
      deployTx,
      ...where2,
    ]);
    if (!reg.status.atCreation || reg.status.creationTx !== deployTx) {
      throw new Error(JSON.stringify(reg.status));
    }
    await fetch(`${pool2.url}/v1/treasuries/${smart}/statement`);
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      await fetch(`${pool2.url}/v1/treasuries/${smart}/statement`);
    }
    const r = await carriedOk(["books", smart, ...where2, "--all"]);
    const st = r.statement as St;
    opensAtZero(st);
    addsUp(st, await xlmOnChain(network.rpcUrl as string, smart));
    if (!st.proven) throw new Error(`not proven: ${st.notes.join(" | ")}`);
    return `creation ${explorer(deployTx)} read by the pool; ledger ${reg.status.fromLedger}; the statement is proven from a verified opening at zero`;
  },
);

const pool3dir = scratch.path("pool-3");
mkdirSync(pool3dir);
const pool3 = await startPool(pool3dir);
await step(
  "a start older than the RPC keeps is moved up to what the RPC keeps, with no verified opening, and the statement refuses to prove",
  async () => {
    const latest = (await server.getLatestLedger()).sequence;
    const from = latest - 130_000;
    // The window moves a ledger every few seconds: read its start before the
    // pool does, so the pool's start can only be at or after it.
    const oldest = (await server.getHealth()).oldestLedger;
    await carriedOk([
      "treasury",
      "register",
      smart,
      "--pool",
      pool3.url,
      "--from-ledger",
      String(from),
    ]);
    const s = await new PoolClient({ baseUrl: pool3.url, chain: false }).bookStatus(smart);
    // The window moves while this runs, and a public RPC's nodes differ by a few ledgers.
    const newest = (await server.getHealth()).oldestLedger + 120;
    if (s.atCreation || s.fromLedger < oldest || s.fromLedger > newest || s.fromLedger <= from) {
      throw new Error(
        `asked ${from}, kept from ${s.fromLedger}, oldest ${oldest}, ${s.atCreation}`,
      );
    }
    await fetch(`${pool3.url}/v1/treasuries/${smart}/statement`);
    await new Promise((r) => setTimeout(r, 1500));
    const r = await carried(["books", smart, "--pool", pool3.url, "--json"]);
    const st = r.json.statement as St;
    if (r.code !== 3 || st.proven || st.opening.kind !== "unknown")
      throw new Error(`exit ${r.code}, proven ${st?.proven}`);
    return `asked from ledger ${from}; the RPC's oldest is ${oldest}; the books start at ${s.fromLedger}, the opening is not verified, so the statement is not proven (exit ${r.code})`;
  },
);

// ------------------------------------------------------------------ classic treasury

const classicKey = await funded("small");
const classicIn = await funded("small");
const dustClassic = await funded("small");
const classicOut = Keypair.random();
const classicPayees = [Keypair.random(), Keypair.random()];
const classic = classicKey.publicKey();
const classicTxs: string[] = [];

async function classicTx(
  from: Keypair,
  ops: ReturnType<typeof Operation.payment>[],
  cosigners?: Keypair[],
) {
  const info = await loadClassicAccount(horizon, from.publicKey());
  const b = new TransactionBuilder(new Account(from.publicKey(), info.sequence), {
    fee: String(1000 * ops.length),
    networkPassphrase: network.passphrase,
  });
  for (const o of ops) b.addOperation(o);
  const tx = b.setTimeout(120).build();
  // The treasury's own key has no weight once its signers are set: they sign for it.
  tx.sign(...(cosigners ?? [from]));
  return (await submitClassic(horizon, tx)).hash;
}

await setup("a classic 2 of 3 treasury is registered and takes in money and dust", async () => {
  classicTxs.push(
    await classicTx(classicKey, [
      ...Object.values(signers).map(
        (k) =>
          Operation.setOptions({ signer: { ed25519PublicKey: k.publicKey(), weight: 1 } }) as never,
      ),
      Operation.setOptions({
        masterWeight: 0,
        lowThreshold: 1,
        medThreshold: 2,
        highThreshold: 2,
      }) as never,
    ]),
  );
  const reg = await carriedOk(["treasury", "register", classic, ...where]);
  if (reg.status.kind !== "classic") throw new Error(JSON.stringify(reg));
  classicTxs.push(
    await classicTx(classicIn, [
      Operation.payment({ destination: classic, asset: Asset.native(), amount: "10" }) as never,
    ]),
    await classicTx(dustClassic, [
      Operation.payment({
        destination: classic,
        asset: Asset.native(),
        amount: "0.0000001",
      }) as never,
    ]),
  );
  return `${classic}: signers changed ${explorer(classicTxs[0] as string)}; 10 XLM in ${explorer(classicTxs[1] as string)}; 1 stroop of dust in ${explorer(classicTxs[2] as string)}`;
});

let classicId = "";
let classicNumber = 0;
await step(
  "a classic payout runs through a proposal, and a payment is also made outside the product",
  async () => {
    const file = csvOf("classic", [
      `${classicPayees[0]?.publicKey()},2,,`,
      `${classicPayees[1]?.publicKey()},3,,`,
    ]);
    const ann = as("ann");
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payees-file",
        file,
        "--create-accounts",
        ...book,
        "--label",
        "classic payroll",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    classicId = made.id;
    for (const k of ["ben", "cai"]) {
      const a = as(k);
      await carriedOk(["approve", classicId, ...where, ...a.args, "--yes"], { stdin: a.stdin });
    }
    const run = await carriedOk(
      ["execute", classicId, ...where, "--key-stdin", "--expect", classicId.slice(0, 12)],
      { stdin: [payer.secret()] },
    );
    if (run.status !== "executed") throw new Error(`status ${run.status}`);
    const hashes = (run.chunks as { txHash: string }[]).map((c) => c.txHash);
    await allOnChain(hashes);
    classicTxs.push(...hashes);
    const view = await client.get(classicId);
    classicNumber = view.unchanged ? 0 : (view.view.number ?? 0);
    const outside = await classicTx(
      classicKey,
      [
        Operation.createAccount({
          destination: classicOut.publicKey(),
          startingBalance: "1",
        }) as never,
      ],
      [signers.ben as Keypair, signers.cai as Keypair],
    );
    classicTxs.push(outside);
    return `proposal ${classicId.slice(0, 12)} (#${classicNumber}) ${(run.chunks as { txHash: string }[]).map((c) => explorer(c.txHash)).join(" ")}; outside payment signed by ben and cai ${explorer(outside)}`;
  },
);

let classicStatement: St;
await step(
  "the classic treasury's books prove themselves from its creation, fees and every operation included",
  async () => {
    await settleBooks(pool.url, classic);
    const r = await carriedOk(["books", classic, ...where, "--all"]);
    classicStatement = r.statement;
    opensAtZero(classicStatement);
    // The balance Horizon holds, read here; with a movement or a fee left out the sum differs.
    const xlm = addsUp(classicStatement, await nativeBalance(classic));
    if (!classicStatement.proven || xlm.proof.status !== "holds") {
      throw new Error(`${JSON.stringify(xlm.proof)} ${classicStatement.notes.join(" | ")}`);
    }
    if (!(xlm.lines as St[]).some((l) => l.movement.kind === "fee"))
      throw new Error("no fee is in the books, though the treasury paid fees");
    const kinds = [...new Set(xlm.lines.map((l: St) => l.movement.kind))].join(", ");
    return `opening 0 at creation, ${xlm.lines.length} movements (${kinds}), closing ${xlm.closing}, added up here, equals Horizon's balance; ${classicTxs.slice(0, 3).map(explorer).join(" ")}`;
  },
);

await step(
  "classic approvers are recovered with the weights they had, proposal lines are linked and an outside payment says so",
  async () => {
    const out = outgoing(classicStatement);
    const linked = out.filter((l) => l.proposal?.id === classicId);
    const outside = out.filter((l) => !l.proposal);
    if (linked.length !== 2 || outside.length !== 1)
      throw new Error(`${linked.length} linked, ${outside.length} outside of ${out.length}`);
    for (const l of linked) {
      const who = (l.approvers ?? []) as St[];
      const approved = [signers.ben?.publicKey(), signers.cai?.publicKey()].sort();
      if (
        JSON.stringify(who.map((a) => a.signer).sort()) !== JSON.stringify(approved) ||
        !who.every((a) => a.weight === 1)
      )
        throw new Error(JSON.stringify(l.approvers));
      if (l.proposal.number !== classicNumber) throw new Error(`number ${l.proposal.number}`);
    }
    const o = outside[0];
    const names = ((o.approvers ?? []) as St[]).map((a) => a.signer).sort();
    const want = [signers.ben?.publicKey(), signers.cai?.publicKey()].sort();
    if (
      !/^no proposal found in /.test(o.approversNote ?? "") ||
      JSON.stringify(names) !== JSON.stringify(want)
    ) {
      throw new Error(JSON.stringify(o));
    }
    return `2 payments linked to proposal #${classicNumber}; the third, signed by ben and cai, is marked "no proposal found"; ${classicTxs.slice(-2).map(explorer).join(" ")}`;
  },
);

await step(
  "classic dust is bucketed, counted and named, and the classic cross-check against contract events agrees",
  async () => {
    const xlm = assetOf(classicStatement, "native");
    if (xlm.dust.count !== 1 || xlm.dust.senders[0]?.address !== dustClassic.publicKey())
      throw new Error(JSON.stringify(xlm.dust));
    const s = await client.bookStatus(classic);
    const c = s.crossChecks.find((x) => x.id === "effects-vs-events");
    if (!c?.ok) throw new Error(c ? c.text : "no cross-check was recorded");
    // Two empty lists also agree: money in, dust, the payout and the outside payment must be in it.
    const pairs = Number(/agree on (\d+) transaction-asset pair/.exec(c.text)?.[1] ?? 0);
    if (pairs < 4) throw new Error(`the cross-check compared too little: ${c.text}`);
    if (xlm.dust.total !== "1") throw new Error(`dust total ${xlm.dust.total}`);
    return `${c.text} Dust: 1 stroop from ${dustClassic.publicKey()} ${explorer(classicTxs[2] as string)}`;
  },
);

await step(
  "the classic audit pack verifies, and still verifies after the treasury moved on",
  async () => {
    const pack = scratch.path("classic-audit.json");
    await carriedOk(["audit", "pack", classic, ...where, "--out", pack]);
    const before = await carriedOk(["audit", "verify", pack]);
    if (!before.ok) throw new Error(`before the treasury moved: ${JSON.stringify(before.checks)}`);
    const sent = await classicTx(
      classicKey,
      [
        Operation.payment({
          destination: classicOut.publicKey(),
          asset: Asset.native(),
          amount: "0.5",
        }) as never,
      ],
      [signers.ben as Keypair, signers.cai as Keypair],
    );
    const r = await carriedOk(["audit", "verify", pack]);
    if (!r.ok) throw new Error(JSON.stringify(r.checks));
    const now = (r.checks as St[]).find((c) => c.id === "balance-now");
    if (now?.status !== "holds") throw new Error(JSON.stringify(now));
    const opening = (r.checks as St[]).find((c) => c.id === "opening");
    if (opening?.status !== "holds") throw new Error(JSON.stringify(opening));
    return `${opening.text} ${now.text} A payment made after the pack ${explorer(sent)}`;
  },
);

// ------------------------------------------------------------------ balance deltas

await step(
  "a classic treasury's creation transaction is read from Horizon and checked: the right one is accepted, a payment passed as a creation is refused",
  async () => {
    const first = await horizon.operations().forAccount(classic).order("asc").limit(1).call();
    const creationHash = (first.records[0] as unknown as { transaction_hash: string })
      .transaction_hash;
    const wrong = await post(pool.url, { treasury: classic, creationTx: classicTxs[1] });
    const why = ((await wrong.json()) as { error?: { message?: string } }).error?.message;
    if (wrong.status !== 422 || !/did not create this account/.test(why ?? ""))
      throw new Error(`a payment as the creation: ${wrong.status} ${why}`);
    const reg = await carriedOk([
      "treasury",
      "register",
      classic,
      "--creation-tx",
      creationHash,
      ...where,
    ]);
    if (!reg.status.atCreation || reg.status.creationTx !== creationHash) {
      throw new Error(JSON.stringify(reg.status));
    }
    await settleBooks(pool.url, classic);
    const r = await carriedOk(["books", classic, ...where, "--all"]);
    if (!r.statement.proven || r.statement.opening.kind !== "creation") {
      throw new Error(`${r.statement.opening.kind} ${r.statement.notes.join(" | ")}`);
    }
    return `creation ${explorer(creationHash)} checked on Horizon; a payment as the creation: HTTP ${wrong.status}; the statement is proven from a verified opening`;
  },
);

await step(
  "the balance layer of the simulation check: a decode that disagrees with the simulated balance change is refused",
  async () => {
    const a = await funded("small");
    const b = Keypair.random();
    await classicTx(a, [
      Operation.createAccount({ destination: b.publicKey(), startingBalance: "2" }) as never,
    ]);
    const acct = await server.getAccount(a.publicKey());
    const sac = Asset.native().contractId(Networks.TESTNET);
    const tx = new TransactionBuilder(acct, { fee: "100000", networkPassphrase: Networks.TESTNET })
      .addOperation(
        new Contract(sac).call(
          "transfer",
          new Address(a.publicKey()).toScVal(),
          new Address(b.publicKey()).toScVal(),
          nativeToScVal(25_000_000n, { type: "i128" }),
        ),
      )
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    const fact = { token: sac, from: a.publicKey(), to: b.publicKey(), amount: 25_000_000n };
    const ok = await checkSimulatedBalances(server, Networks.TESTNET, sim, [fact], a.publicKey());
    const bad = await checkSimulatedBalances(
      server,
      Networks.TESTNET,
      sim,
      [{ ...fact, amount: 26_000_000n }],
      a.publicKey(),
    );
    if (!ok.ok || ok.checked.length !== 1 || bad.ok || bad.mismatches.length !== 2) {
      throw new Error(JSON.stringify({ ok, bad }));
    }
    return `the native token's contract is checked by balance: ${a.publicKey().slice(0, 6)}... -25 XLM and ${b.publicKey().slice(0, 6)}... +25 XLM agree with the decode; a decode of 26 is refused: ${bad.mismatches[0]}`;
  },
);

await step(
  "the spending report sums what the treasury paid by payee and month, proved, and agrees with the statement",
  async () => {
    const r = await carriedOk(["books", "report", smart, ...where, ...book]);
    const report = r.report as St;
    if (!report.proven) throw new Error("the report is not proven");
    const paid = (report.rows as St[]).filter((x) => x.kind === "paid");
    const units = (t: string): bigint => {
      const [whole, part = ""] = t.split(".");
      return BigInt(`${whole}${part.padEnd(7, "0")}`);
    };
    // The two payroll proposals paid these three payees 2, 3 and 4 XLM.
    smartRecipients.forEach((k, i) => {
      const got = paid
        .filter((x) => x.payee === k.publicKey())
        .reduce((n, x) => n + units(x.amount), 0n);
      if (got !== BigInt(i + 2) * XLM) throw new Error(`payee ${i + 1}: ${got} stroops`);
    });
    // The treasury has moved since the earlier claims, so the report is compared with a new read.
    const now = (await carriedOk(["books", smart, ...where, "--all"])).statement as St;
    opensAtZero(now);
    addsUp(now, await xlmOnChain(network.rpcUrl as string, smart));
    for (const a of now.assets as St[]) {
      const inReport = (report.rows as St[])
        .filter((x) => x.asset === a.asset)
        .reduce((n, x) => n + units(x.amount), 0n);
      const inStatement = (a.lines as St[])
        .map((l) => BigInt(l.movement.delta))
        .filter((d) => d < 0n)
        .reduce((n, d) => n - d, 0n);
      if (inReport !== inStatement) throw new Error(`${a.asset}: ${inReport} and ${inStatement}`);
    }
    // By payee and by month, summed here from the statement's own lines.
    const byHand = new Map<string, bigint>();
    for (const l of outgoing(now)) {
      const month = new Date(l.movement.closedAt * 1000).toISOString().slice(0, 7);
      const key = `${month} ${l.movement.counterparty}`;
      byHand.set(key, (byHand.get(key) ?? 0n) - BigInt(l.movement.delta));
    }
    const said = paid.map((x) => `${x.period} ${x.payee} ${units(x.amount)}`).sort();
    const want = [...byHand].map(([key, sum]) => `${key} ${sum}`).sort();
    if (JSON.stringify(said) !== JSON.stringify(want))
      throw new Error(`the report pays ${said.join("; ")}; the statement ${want.join("; ")}`);
    return `${paid.length} lines of payments across ${(report.assets as St[]).length} assets, equal by payee and month to the statement's outgoing movements`;
  },
);

await step(
  "a current signer attests the audit pack and carried audit verify says who vouched for it; carried audit attest refuses a key that is not a signer, and the attestation does not fit a changed pack",
  async () => {
    const attested = scratch.path("smart-audit-attested.json");
    const a = as("ann");
    await carriedOk(["audit", "attest", smartPack, ...a.args, "--out", attested, "--yes"], {
      stdin: a.stdin,
    });
    const good = await carriedOk(["audit", "verify", attested]);
    const vouched = (good.checks as St[]).filter((c) => c.id === "attestation");
    const ann = (signers.ann as Keypair).publicKey();
    if (vouched.length !== 1 || vouched[0].status !== "holds" || !vouched[0].text.includes(ann))
      throw new Error(JSON.stringify(vouched));
    await carriedOk(["key", "new", "stranger", "--keys-dir", keys, "--passphrase-stdin"], {
      stdin: [PASS],
    });
    const x = as("stranger");
    const refused = await carried(
      ["audit", "attest", smartPack, ...x.args, "--out", scratch.path("no.json"), "--yes"],
      { stdin: x.stdin },
    );
    if (refused.code !== 2 || !/is not a current signer/.test(refused.stderr))
      throw new Error(`a stranger was not refused (exit ${refused.code})`);
    // Changed content with a digest that matches it again: only the signature can tell.
    const pack = JSON.parse(readFileSync(attested, "utf8"));
    const { digest: _old, attestations, ...body } = pack;
    body.createdAt += 1;
    const redated = scratch.path("smart-audit-redated.json");
    writeFileSync(redated, JSON.stringify({ ...body, digest: digestOf(body), attestations }));
    const r = await carried(["audit", "verify", redated, "--json"]);
    const failed = (r.json.checks as St[])
      .filter((c) => c.status === "failed")
      .map((c) => c.id)
      .join(",");
    if (r.code !== 1 || failed !== "attestation")
      throw new Error(`exit ${r.code}, failed: ${failed}`);
    return `holds for ${ann}; a stranger's key is refused; a re-digested edit: exit 1, failed check: attestation`;
  },
);

stopPools();
scratch.remove();
finish("Books");
