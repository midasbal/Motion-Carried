import {
  type AssetStatement,
  address,
  TESTNET_CONTRACTS as C,
  NetworkBusy,
  newFundedKeypair,
  readContract,
  readHeldOrder,
  readSmartState,
  sendSignedSoroban,
  simulateOrderPayment,
  standingOrderPolicy,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  triggerOrder,
} from "@motion-carried/core";
import {
  Keypair,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import {
  carried,
  carriedOk,
  carriedRefused,
  type Json,
  keystoreAs,
  LIVE_PASSPHRASE,
  text,
  txsOf,
} from "./carried-driver.js";
import { shortId } from "./checks.js";
import { startPool, stopPools } from "./localpool.js";
import { scratchDir } from "./scratch.js";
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
  Skip,
  sendNative,
  server,
  setup,
  skip,
  step,
  XLM,
} from "./support.js";

/**
 * Standing orders, end to end, through the real `carried` program against the pinned policy on the
 * test network, with a period of 60 seconds so every claim of the spec can be seen in a few minutes.
 * A stranger's key (one that is no signer of anything) sends every payment. The only things not done
 * through `carried` are the ones it has no command for: making the payees' accounts, sending XLM to a
 * new treasury's address, and the replay and one-payee checks, which need the signed transaction or
 * a payment the command would never build (they use the library's own functions).
 */
const scratch = scratchDir("orders");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const as = keystoreAs(keys);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const root = await funded("small");
const payees = Array.from({ length: 4 }, () => Keypair.random());
await setup("payee accounts, made by a helper key", async () => {
  return `${payees.length} accounts ${explorer(await createAccounts(root, payees))}`;
});
const payee = (n: number): string => (payees[n] as Keypair).publicKey();

const addr: Record<string, string> = {};
async function newKey(name: string, fund = false): Promise<string> {
  if (fund) noteFaucetCall();
  const r = await carriedOk(
    ["key", "new", name, "--keys-dir", keys, "--passphrase-stdin", ...(fund ? ["--fund"] : [])],
    { stdin: [PASS] },
  );
  return r.publicKey as string;
}
await setup(
  "keys: four signers, one of them funded, a second treasury's key, and a stranger",
  async () => {
    addr.alice = await newKey("alice", true);
    for (const n of ["bob", "carol", "dave"]) addr[n] = await newKey(n);
    addr.solo = await newKey("solo", true);
    for (const n of ["solo2", "solo3"]) addr[n] = await newKey(n);
    addr.stranger = await newKey("stranger", true);
    addr.stranger2 = await newKey("stranger2", true);
    return `9 keys; alice, solo and both strangers funded from the faucet`;
  },
);

const approve = (id: string, by: string): Promise<Json> => {
  const a = as(by);
  return carriedOk(["approve", id, ...where, ...a.args, "--expect", shortId(id)], {
    stdin: a.stdin,
  });
};
const executeAs = (id: string, by: string): Promise<Json> => {
  const a = as(by);
  return carriedOk(["execute", id, ...where, ...a.args, "--expect", shortId(id)], {
    stdin: a.stdin,
  });
};

/** A governance command from its dry run to the chain; the approvers are the keys that approve. */
async function govern(
  command: string[],
  o: { by: string; approvers: readonly string[] },
): Promise<{ dry: Json; id: string; txs: string[] }> {
  const dry = await carriedOk([...command, ...where, "--keys-dir", keys, "--dry-run"]);
  const a = as(o.by);
  const posted = await carriedOk(
    [...command, ...where, ...a.args, "--expect", dry.changeId as string],
    {
      stdin: a.stdin,
    },
  );
  const id = posted.id as string;
  for (const who of o.approvers) await approve(id, who);
  const ran = await executeAs(id, o.by);
  if (ran.status !== "executed") throw new Error(`the change ended ${ran.status}`);
  return { dry, id, txs: txsOf(ran) };
}

const rulesOf = async (t: string) =>
  (await readSmartState(server, network, t, TESTNET_READ_SOURCE, TESTNET_POLICIES, {})).rules;

const planCode = (r: { stderr: string; stdout: string }): string => {
  const m = /--expect (\S+)/.exec(`${r.stderr}\n${r.stdout}`);
  if (!m) throw new Error("no plan code in the output");
  return m[1] as string;
};

async function makeTreasury(name: string, signers: string[], key: string, threshold: number) {
  const args = [
    "treasury",
    "create",
    "smart",
    "--name",
    name,
    ...signers.flatMap((s) => ["--signer", s]),
    "--governance-threshold",
    String(threshold),
    "--payout-threshold",
    String(threshold),
    "--limit",
    "1000",
    "--key",
    key,
    "--passphrase-stdin",
    "--same-passphrase",
    "--keys-dir",
    keys,
    ...where,
  ];
  const plan = await carried([...args, "--json"], { stdin: [PASS] });
  const made = await carriedOk([...args, "--expect", planCode(plan)], { stdin: [PASS] });
  if (!made.complete || !made.safeToFund)
    throw new Error(`treasury ${name} is not complete and safe`);
  return made;
}

let T1 = "";
let govRule = 1;
let payoutRule = 2;
await setup(
  "the first treasury: alice, bob and carol govern and pay; dave is added to the payout rule only",
  async () => {
    const made = await makeTreasury("orders treasury", ["alice", "bob", "carol"], "alice", 2);
    T1 = made.account as string;
    govRule = made.governanceRuleId as number;
    payoutRule = made.payoutRuleId as number;
    const res = await govern(
      ["govern", "add-signer", T1, "--signer", "dave", "--rule", String(payoutRule)],
      { by: "alice", approvers: ["alice", "bob"] },
    );
    const rules = await rulesOf(T1);
    if (rules.find((r) => r.id === govRule)?.signers.length !== 3)
      throw new Error("the governance rule changed");
    if (rules.find((r) => r.id === payoutRule)?.signers.length !== 4)
      throw new Error("dave is not on the payout rule");
    return `${T1}; governance rule ${govRule} has three signers, the payout rule ${payoutRule} four; ${links(res.txs)}`;
  },
);
await setup("fund the first treasury with 20 XLM", async () =>
  explorer(await sendNative(root, T1, 20n * XLM)),
);

const policy = standingOrderPolicy(network);
/** The first due time, a whole minute in UTC two to three minutes ahead: the same text in the dry run and the post, so the plan's code matches (a time counted from now would differ between the two runs). */
const firstDue = (): string => {
  const t = new Date(Math.ceil((Date.now() + 150_000) / 60_000) * 60_000);
  return t.toISOString().slice(0, 16);
};
const orderArgs = (t: string, name: string, to: string, payments = 3): string[] => {
  const first = firstDue();
  return [
    "order",
    "create",
    t,
    "--token",
    "native",
    "--to",
    to,
    "--amount",
    "1",
    "--every",
    "60s",
    "--payments",
    String(payments),
    "--first",
    first,
    "--name",
    name,
  ];
};

// ---------------------------------------------------------------- creation: who approves it

let orderRule = 0;
await step(
  "creating an order approved by payout-level signers only is refused, and the governance signers approve the real one",
  async () => {
    const cmd = orderArgs(T1, "pay-acme", payee(0));
    const dry = await carriedOk([...cmd, ...where, "--keys-dir", keys, "--dry-run"]);
    const a = as("alice");
    const posted = await carriedOk(
      [...cmd, ...where, ...a.args, "--expect", dry.changeId as string],
      { stdin: a.stdin },
    );
    const id = posted.id as string;
    // dave signs the payout rule, not the governance rule this change needs.
    for (const who of ["dave"]) {
      const refused = await carriedRefused(
        ["approve", id, ...where, ...as(who).args, "--expect", shortId(id)],
        { stdin: as(who).stdin },
      );
      if (!/is not a signer of the rules this proposal uses/.test(refused.message))
        throw new Error(refused.message);
    }
    const early = await carriedRefused(
      ["execute", id, ...where, ...a.args, "--expect", shortId(id)],
      { stdin: a.stdin },
    );
    await approve(id, "alice");
    await approve(id, "bob");
    const ran = await executeAs(id, "alice");
    if (ran.status !== "executed") throw new Error(`ended ${ran.status}`);
    await allOnChain(txsOf(ran));
    const held = (await rulesOf(T1)).filter((r) => r.name === "pay-acme");
    if (held.length !== 1) throw new Error("the order's rule is not on the treasury");
    orderRule = (held[0] as { id: number }).id;
    return `payout-only approvals refused (an early execute: ${
      early.message
        .split("\n")
        .find((l) => /approv|threshold|ready/i.test(l))
        ?.trim()
        .slice(0, 140) ?? "refused"
    }); alice and bob (governance) approved and rule ${orderRule} exists; ${links(txsOf(ran))}`;
  },
);

// ---------------------------------------------------------------- reading it

await step(
  "the order list and the plan's words match what the contract itself reports (get_order)",
  async () => {
    const list = await carriedOk(["order", "list", T1]);
    const row = (list.orders as Json[]).find((o) => o.rule === orderRule);
    if (!row) throw new Error("the list does not show the order");
    const held = await readHeldOrder(server, network, T1, orderRule, TESTNET_READ_SOURCE);
    const o = held.order;
    const same =
      row.token === o.token &&
      row.payee === o.payee &&
      row.amount === o.amount.toString() &&
      row.periodSeconds === o.periodSeconds.toString() &&
      row.payments === o.payments &&
      row.paymentsLeft === o.paymentsLeft &&
      row.nextDue === o.nextDue.toString();
    if (!same)
      throw new Error(
        `list ${JSON.stringify(row)} differs from the contract ${JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`,
      );
    if (held.policy !== policy)
      throw new Error(`the order is on ${held.policy}, not the pinned ${policy}`);
    const human = await carried(["order", "list", T1]);
    const words = text(human);
    if (!/60 seconds|every minute|1 minute/i.test(words) && !/60/.test(words))
      throw new Error(`the list says: ${words.slice(0, 300)}`);
    return `order list and get_order agree: ${o.payments} payments of ${o.amount} stroops of the native token to ${o.payee} every ${o.periodSeconds} s, next due ${o.nextDue}; on the pinned policy`;
  },
  { retry: "read-only" },
);

await step(
  "carried health lists the order's entry among the treasury's own",
  async () => {
    const entries = (await carriedOk(["health", T1])).entries as {
      label?: string;
      role: string;
      address?: string;
      daysLeft?: number;
    }[];
    const mine = entries.filter((e) => /standing order of rule/.test(e.label ?? ""));
    const found = mine.find((e) => (e.label ?? "").includes(`rule ${orderRule}`));
    if (!found)
      throw new Error(
        `health lists no entry for rule ${orderRule}: ${entries.map((e) => e.label).join("; ")}`,
      );
    if (found.address !== policy) throw new Error(`the entry is stored by ${found.address}`);
    return `the entry of rule ${orderRule}, stored by ${policy}, is listed with ${(found.daysLeft ?? 0).toFixed(1)} days left`;
  },
  { retry: "read-only" },
);

// ---------------------------------------------------------------- when it is due

async function waitUntilDue(t: string, rule: number): Promise<void> {
  for (;;) {
    const list = await carriedOk(["order", "list", t]);
    const row = (list.orders as Json[]).find((o) => o.rule === rule) as Json;
    if (BigInt(row.closeTime ?? list.closeTime) >= BigInt(row.nextDue)) return;
    await sleep(5_000);
  }
}
const paymentOf = (t: string, rule: number, to: string, amount: bigint, token: string) => ({
  account: t,
  token,
  payee: to,
  amount,
  ruleId: rule,
});
const dry = { server, network, payer: { publicKey: () => TESTNET_READ_SOURCE } };

await step(
  "before it is due the network itself refuses the payment, with the typed error",
  async () => {
    const held = await readHeldOrder(server, network, T1, orderRule, TESTNET_READ_SOURCE);
    const closeNow = Number((await server.getLatestLedger()).closeTime);
    if (BigInt(closeNow) >= held.order.nextDue)
      throw new Skip("the order was already due when this was asked");
    const verdict = await simulateOrderPayment(
      dry,
      paymentOf(T1, orderRule, held.order.payee, held.order.amount, held.order.token),
    );
    if (verdict.ok || verdict.code !== 3310) throw new Error(`verdict ${JSON.stringify(verdict)}`);
    return `refused before the due time: ${verdict.error.split("\n")[0]}`;
  },
);
await waitUntilDue(T1, orderRule);

await step(
  "a payment to another payee, and one of another amount, are refused by the network under the order's rule",
  async () => {
    const held = await readHeldOrder(server, network, T1, orderRule, TESTNET_READ_SOURCE);
    const o = held.order;
    const right = await simulateOrderPayment(
      dry,
      paymentOf(T1, orderRule, o.payee, o.amount, o.token),
    );
    if (!right.ok)
      throw new Error(`the exact payment is refused when due: ${JSON.stringify(right)}`);
    const wrongPayee = await simulateOrderPayment(
      dry,
      paymentOf(T1, orderRule, payee(2), o.amount, o.token),
    );
    const wrongAmount = await simulateOrderPayment(
      dry,
      paymentOf(T1, orderRule, o.payee, o.amount + 1n, o.token),
    );
    if (wrongPayee.ok || wrongPayee.code !== 3304)
      throw new Error(`other payee: ${JSON.stringify(wrongPayee)}`);
    if (wrongAmount.ok || wrongAmount.code !== 3305)
      throw new Error(`other amount: ${JSON.stringify(wrongAmount)}`);
    return `the exact payment would run; another payee: ${wrongPayee.error.split("\n")[0]}; one stroop more: ${wrongAmount.error.split("\n")[0]}`;
  },
);

// ---------------------------------------------------------------- payments

const treasuryBalance = async (t: string): Promise<bigint> =>
  scValToNative(
    await readContract(server, network, TESTNET_READ_SOURCE, C.nativeAsset, "balance", [
      address(t),
    ]),
  ) as bigint;
const payeeBalance = (n: number): Promise<bigint> => nativeBalance(payee(n));
const triggerAs = (who: string, rule: number, t = T1) =>
  carried(["order", "trigger", t, "--rule", String(rule), ...as(who).args, "--yes", "--json"], {
    stdin: as(who).stdin,
  });

let firstPaidAt = 0;
await step(
  "a stranger's key sends the first payment: the payee gains exactly the amount, the payee check ran, and the books prove it",
  async () => {
    const before = await payeeBalance(0);
    const r = await triggerAs("stranger", orderRule);
    if (r.code !== 0) throw new Error(`exit ${r.code}: ${text(r).slice(-400)}`);
    const after = await payeeBalance(0);
    if (after - before !== 1n * XLM) throw new Error(`the payee gained ${after - before}`);
    if (!/payee|recipient|account/i.test(r.stderr))
      throw new Error(`no payee check in: ${r.stderr.slice(0, 300)}`);
    const hash = r.json.hash as string;
    await allOnChain([hash]);
    firstPaidAt = Date.now();
    const b = await carried(["books", T1, ...where, "--all", "--json"]);
    const st = b.json.statement;
    if (b.code !== 0 || !st?.proven)
      throw new Error(`books exit ${b.code}: ${text(b).slice(-300)}`);
    const lines = (st.assets as AssetStatement[])
      .flatMap((a) => a.lines)
      .filter((l) => l.movement.txHash === hash);
    if (lines.length !== 1 || BigInt(lines[0]?.movement.delta ?? 0) !== -1n * XLM)
      throw new Error(`the books do not show the payment: ${JSON.stringify(lines)}`);
    return `payee +${after - before} stroops, ${r.json.paymentsLeft} left, payee check printed, books prove it and add up; ${explorer(hash)}`;
  },
);

await step(
  "a second payment in the same period is refused: by the command, and by the network with the typed error",
  async () => {
    const r = await triggerAs("stranger2", orderRule);
    if (r.code === 0) throw new Error("the second payment was sent");
    const verdict = await carried([
      "order",
      "trigger",
      T1,
      "--rule",
      String(orderRule),
      "--dry-run",
      "--json",
    ]);
    if (verdict.code === 0 || !/3310|not due/i.test(text(verdict)))
      throw new Error(`dry run: ${text(verdict).slice(-300)}`);
    return `the command refused (${text(r).trim().split("\n").slice(-1)[0]?.slice(0, 120)}); the network's own answer: not due`;
  },
);

await step(
  "the next period pays again, shown with the close times read from the chain",
  async () => {
    await waitUntilDue(T1, orderRule);
    const before = await payeeBalance(0);
    const r = await triggerAs("stranger2", orderRule);
    if (r.code !== 0) throw new Error(`exit ${r.code}: ${text(r).slice(-400)}`);
    const after = await payeeBalance(0);
    if (after - before !== 1n * XLM) throw new Error(`the payee gained ${after - before}`);
    await allOnChain([r.json.hash as string]);
    return `after ${Math.round((Date.now() - firstPaidAt) / 1000)} s the second payment paid exactly 1 XLM, ${r.json.paymentsLeft} left; ${explorer(r.json.hash)}`;
  },
);

await step(
  "the last payment is sent, the same signed transaction sent again is refused, and the next payment is refused as finished",
  async () => {
    await waitUntilDue(T1, orderRule);
    noteFaucetCall();
    const sender = await newFundedKeypair(network);
    let sent: { transaction: Transaction; entry: xdr.SorobanAuthorizationEntry } | undefined;
    const before = await payeeBalance(0);
    const res = await triggerOrder(
      {
        server,
        network,
        payer: sender,
        source: TESTNET_READ_SOURCE,
        onPrepared: (s) => {
          sent = s;
        },
      },
      T1,
      orderRule,
    );
    const after = await payeeBalance(0);
    if (after - before !== 1n * XLM || res.paymentsLeftAfter !== 0)
      throw new Error("the last payment did not pay exactly");
    if (!sent) throw new Error("the transaction was not captured");
    // The command signs a copy; signing the same bytes with the same key gives the same signed transaction.
    const signedAgain = TransactionBuilder.fromXDR(
      sent.transaction.toXDR(),
      network.passphrase,
    ) as Transaction;
    signedAgain.sign(sender);
    if (Buffer.from(signedAgain.hash()).toString("hex") !== res.hash)
      throw new Error("the rebuilt transaction is not the one that was sent");
    // The network may answer "try again" to a transaction it already has: wait for the ledger to
    // close over it and ask again, up to three times, until it gives an answer about this one.
    let again: Awaited<ReturnType<typeof sendSignedSoroban>>["sent"] | undefined;
    for (let i = 0; i < 3 && again === undefined; i++) {
      await sleep(10_000);
      try {
        again = (await sendSignedSoroban(server, signedAgain)).sent;
      } catch (e) {
        if (!(e instanceof NetworkBusy)) throw e;
      }
    }
    if (again === undefined) throw new Error("the network gave no answer to the second send");
    if (again.status === "PENDING") {
      await sleep(8_000);
      throw new Error("the same signed transaction was accepted a second time");
    }
    const held = await readHeldOrder(server, network, T1, orderRule, TESTNET_READ_SOURCE);
    const next = await simulateOrderPayment(
      dry,
      paymentOf(T1, orderRule, held.order.payee, held.order.amount, held.order.token),
    );
    if (next.ok || next.code !== 3309) throw new Error(`next: ${JSON.stringify(next)}`);
    const list = await carriedOk(["order", "list", T1]);
    const row = (list.orders as Json[]).find((o) => o.rule === orderRule) as Json;
    if (row.status !== "finished") throw new Error(`status ${row.status}`);
    return `payment 3 of 3 paid; the same signed transaction was ${again.status} (${again.errorResult ? "bad sequence" : "refused"}); the next payment: ${next.error.split("\n")[0]}; list says finished; ${explorer(res.hash)}`;
  },
);

// ---------------------------------------------------------------- a second treasury

let T2 = "";
await setup("a second treasury, three signers, funded with 5 XLM", async () => {
  const made = await makeTreasury("orders treasury two", ["solo", "solo2", "solo3"], "solo", 2);
  T2 = made.account as string;
  return `${T2} ${explorer(await sendNative(root, T2, 5n * XLM))}`;
});

let ruleThree = 0;
let ruleTwo = 0;
await step(
  "a second treasury on the same policy cannot touch the first one's order, nor use its rule",
  async () => {
    // One live order on each treasury, same terms, same shared policy.
    const first = await govern(orderArgs(T1, "pay-three", payee(3)), {
      by: "alice",
      approvers: ["alice", "bob"],
    });
    const second = await govern(orderArgs(T2, "pay-two", payee(1), 2), {
      by: "solo",
      approvers: ["solo", "solo2"],
    });
    ruleThree = (await rulesOf(T1)).find((r) => r.name === "pay-three")?.id as number;
    ruleTwo = (await rulesOf(T2)).find((r) => r.name === "pay-two")?.id as number;
    const was = await readHeldOrder(server, network, T1, ruleThree, TESTNET_READ_SOURCE);
    const heldT1 = await treasuryBalance(T1);
    // The second treasury under the first one's rule number, which it does not hold.
    if ((await rulesOf(T2)).some((r) => r.id === ruleThree))
      throw new Error("rule ids coincide: the check would prove nothing");
    const foreign = await simulateOrderPayment(
      dry,
      paymentOf(T2, ruleThree, was.order.payee, was.order.amount, was.order.token),
    );
    if (foreign.ok) throw new Error("the second treasury paid under a rule it does not have");
    await waitUntilDue(T2, ruleTwo);
    const r = await triggerAs("stranger", ruleTwo, T2);
    if (r.code !== 0)
      throw new Error(`the second treasury's own order: exit ${r.code}: ${text(r).slice(-300)}`);
    const now = await readHeldOrder(server, network, T1, ruleThree, TESTNET_READ_SOURCE);
    if (
      now.order.paymentsLeft !== was.order.paymentsLeft ||
      now.order.nextDue !== was.order.nextDue
    )
      throw new Error("the first treasury's order moved");
    if ((await treasuryBalance(T1)) !== heldT1)
      throw new Error("the first treasury's balance moved");
    await allOnChain([...first.txs, ...second.txs, r.json.hash as string]);
    return `treasury two under rule ${ruleThree}: refused (${foreign.error.split("\n")[0]}); its own order paid ${explorer(r.json.hash)}; the first treasury's order (${now.order.paymentsLeft} left) and balance did not move; ${links([...first.txs, ...second.txs])}`;
  },
);

// ---------------------------------------------------------------- cancel

await step("governance cancels an order, and a trigger after that is refused", async () => {
  const rule = ruleThree;
  const res = await govern(["order", "cancel", T1, "--rule", String(rule)], {
    by: "alice",
    approvers: ["alice", "bob"],
  });
  await allOnChain(res.txs);
  const gone = (await rulesOf(T1)).some((r) => r.id === rule);
  if (gone) throw new Error("the rule is still on the treasury");
  const r = await triggerAs("stranger", rule);
  if (r.code === 0) throw new Error("a trigger after the cancel was accepted");
  return `rule ${rule} removed ${links(res.txs)}; the trigger was refused: ${text(r).trim().split("\n").slice(-1)[0]?.slice(0, 140)}`;
});

skip(
  "an order's entry that has archived is restored by the trigger",
  "no entry of an order has archived on the test network: the weighted policies archive after about 12 to 25 days and an order's entry is kept alive by carried extend, so there is nothing archived to restore; the restore path is unit tested only",
);

stopPools();
scratch.remove();
finish("standing orders");
