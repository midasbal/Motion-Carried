import {
  createHorizon,
  FORCE_WRAP_SWITCH,
  MAX_PLAIN_FEE,
  measurePriceFactor,
  PoolClient,
  readSmartState,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import {
  carried,
  carriedOk,
  type Json,
  keystoreAs,
  LIVE_PASSPHRASE,
  text,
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
  sendNative,
  server,
  step,
  XLM,
} from "./support.js";

/**
 * A treasury made with every Soroban step wrapped in a fee-bump against one made plain at the same
 * moment, and a payout executed wrapped. The wrap is forced here through the process switch that
 * only tests and this check use; at today's prices no step needs it yet, and the unit tests
 * cover a fee over the plain limit at its boundary.
 */
const scratch = scratchDir("fee-bump");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const as = keystoreAs(keys);
const horizon = createHorizon(network);
const client = new PoolClient({ baseUrl: pool.url, chain: false });
const WRAPPED = { env: { [FORCE_WRAP_SWITCH]: "1" } };

const payerPlain = await funded("standard");
const payerWrapped = await funded("standard");

const rulesOf = async (treasury: string) =>
  (await readSmartState(server, network, treasury, TESTNET_READ_SOURCE, TESTNET_POLICIES, {}))
    .rules;

/** Anything that names the treasury, so two treasuries can be compared field by field. */
const without = (value: unknown, treasury: string): string =>
  JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).replaceAll(
    treasury,
    "TREASURY",
  );

const createArgs = (payer: string): string[] => [
  "treasury",
  "create",
  "smart",
  "--no-extend",
  "--name",
  "fee bump check",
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
  payer,
  "--passphrase-stdin",
  "--same-passphrase",
  "--keys-dir",
  keys,
  ...where,
];

const codeOf = (text_: string): string => {
  const m = /--expect (\S+)/.exec(text_);
  if (!m) throw new Error(`no plan code in: ${text_.slice(-300)}`);
  return m[1] as string;
};

/** The plan, then the creation with its code; `env` only changes the one process that sends. */
async function create(payer: string, env: Record<string, string> = {}): Promise<Json> {
  const opts = { stdin: [PASS], env };
  const plan = await carried([...createArgs(payer), "--json"], opts);
  if (plan.code !== 2)
    throw new Error(`the plan run exited ${plan.code}: ${text(plan).slice(-300)}`);
  return carriedOk([...createArgs(payer), "--expect", codeOf(text(plan))], opts);
}

await step(
  "two payers and three signer keys are put in one keystore with the program's own commands",
  async () => {
    for (const [name, pair] of [
      ["payer-plain", payerPlain],
      ["payer-wrapped", payerWrapped],
    ] as const) {
      await carriedOk(
        ["key", "import", name, "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
        { stdin: [pair.secret(), PASS] },
      );
    }
    for (const n of ["alice", "bob", "carol"]) {
      await carriedOk(["key", "new", n, "--keys-dir", keys, "--passphrase-stdin"], {
        stdin: [PASS],
      });
    }
    return "payer-plain, payer-wrapped, alice, bob, carol";
  },
);

const made: Record<"plain" | "wrapped", Json> = { plain: {}, wrapped: {} };
await step(
  "a treasury made with every step wrapped in a fee-bump ends in the same state as one made plain at the same moment: the same rules, signers, thresholds, policies, findings and steps, and each step landed as a fee-bump paid by the creator",
  async () => {
    const [plain, wrapped] = await Promise.all([
      create("payer-plain"),
      create("payer-wrapped", WRAPPED.env),
    ]);
    made.plain = plain;
    made.wrapped = wrapped;
    const [tp, tw] = [plain.account as string, wrapped.account as string];
    if (tp === tw) throw new Error("both creations made the same treasury");
    for (const m of [plain, wrapped]) {
      if (m.mode !== "full" || !m.complete || !m.safeToFund || !m.registered)
        throw new Error(
          `mode ${m.mode}, complete ${m.complete}, safeToFund ${m.safeToFund}, registered ${m.registered}`,
        );
    }
    // What the creation reports, field by field.
    const fields = [
      "mode",
      "complete",
      "safeToFund",
      "registered",
      "rules",
      "findings",
      "governanceRuleId",
      "payoutRuleId",
      "name",
      "network",
    ];
    for (const f of fields) {
      const a = without(plain[f], tp);
      const b = without(wrapped[f], tw);
      if (a !== b)
        throw new Error(`${f} differs: plain ${a.slice(0, 300)} wrapped ${b.slice(0, 300)}`);
    }
    const stepNames = (m: Json): string =>
      (m.steps as { step: string }[]).map((s) => s.step).join(" | ");
    if (stepNames(plain) !== stepNames(wrapped))
      throw new Error(`the steps differ: ${stepNames(plain)} against ${stepNames(wrapped)}`);
    // What is on the chain, field by field: the rules as read from the contract, and the check's answer.
    const [rp, rw] = [await rulesOf(tp), await rulesOf(tw)];
    if (without(rp, tp) !== without(rw, tw))
      throw new Error(`the rules on chain differ: ${without(rp, tp)} against ${without(rw, tw)}`);
    if (rp.some((r) => r.scope.kind === "default" || r.id === 0))
      throw new Error("a Default rule is still on a treasury");
    const [cp, cw] = [
      await carriedOk(["check", tp, "--keys-dir", keys]),
      await carriedOk(["check", tw, "--keys-dir", keys]),
    ];
    if (without(cp, tp) !== without(cw, tw))
      throw new Error(
        `the check differs: ${without(cp, tp).slice(0, 300)} against ${without(cw, tw).slice(0, 300)}`,
      );
    // How each step landed.
    const hashes = (m: Json): string[] =>
      (m.steps as { txHash: string | null }[])
        .map((s) => s.txHash)
        .filter((h): h is string => h !== null);
    await allOnChain([...hashes(plain), ...hashes(wrapped)]);
    const landed = async (hash: string) =>
      (await horizon.transactions().transaction(hash).call()) as unknown as {
        fee_account: string;
        fee_bump_transaction?: { hash: string };
        inner_transaction?: { hash: string };
        successful: boolean;
      };
    for (const h of hashes(plain)) {
      const t = await landed(h);
      if (t.fee_bump_transaction) throw new Error(`the plain creation's ${h} was a fee-bump`);
    }
    const payerOf = payerWrapped.publicKey();
    for (const h of hashes(wrapped)) {
      const t = await landed(h);
      if (!t.successful || !t.fee_bump_transaction || !t.inner_transaction)
        throw new Error(
          `the wrapped creation's ${h} did not land as a fee-bump: ${JSON.stringify(t).slice(0, 200)}`,
        );
      if (t.fee_account !== payerOf)
        throw new Error(`${h} was paid by ${t.fee_account}, not the creator`);
    }
    return `plain ${tp} and wrapped ${tw}: ${fields.length} fields, ${rp.length} rules on chain and the check's answer are equal; plain steps ${links(hashes(plain))}; wrapped steps ${links(hashes(wrapped))}`;
  },
);

let payee: Keypair;
await step(
  "a payout from the wrapped treasury is proposed, approved by two signers and executed in a fee-bump paid by the executor, and the payee receives it",
  async () => {
    const T = made.wrapped.account as string;
    const rule = made.wrapped.payoutRuleId as number;
    payee = Keypair.random();
    await createAccounts(payerWrapped, [payee]);
    await sendNative(payerWrapped, T, 20n * XLM);
    const a = as("alice");
    const posted = await carriedOk(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        T,
        "--rule",
        String(rule),
        "--payee",
        `${payee.publicKey()}:3`,
        "--label",
        "wrapped payout",
        ...a.args,
        "--yes",
      ],
      { stdin: a.stdin },
    );
    const id = posted.id as string;
    for (const who of ["alice", "bob"]) {
      const s = as(who);
      await carriedOk(["approve", id, ...where, ...s.args, "--expect", shortId(id)], {
        stdin: s.stdin,
      });
    }
    const before = await nativeBalance(payee.publicKey());
    const payer = as("payer-wrapped");
    const ran = await carriedOk(["execute", id, ...where, ...payer.args, "--expect", shortId(id)], {
      stdin: payer.stdin,
      env: WRAPPED.env,
    });
    if (ran.status !== "executed") throw new Error(`the payout ended ${ran.status}`);
    const hashes = ((ran.chunks ?? []) as { txHash?: string }[])
      .map((c) => c.txHash ?? "")
      .filter(Boolean);
    await allOnChain(hashes);
    for (const h of hashes) {
      const t = (await horizon.transactions().transaction(h).call()) as unknown as {
        fee_account: string;
        fee_bump_transaction?: { hash: string };
      };
      if (!t.fee_bump_transaction || t.fee_account !== payerWrapped.publicKey())
        throw new Error(`the payout ${h} was not a fee-bump paid by the executor`);
    }
    const after = await nativeBalance(payee.publicKey());
    if (after - before !== 3n * XLM)
      throw new Error(`the payee received ${after - before} stroops`);
    const book = await client.bookStatus(T);
    if (book.kind !== "smart") throw new Error(`the books: ${JSON.stringify(book)}`);
    return `3 XLM reached ${payee.publicKey()} in a fee-bump ${links(hashes)} (${explorer(hashes[0] ?? "")})`;
  },
);

await step(
  "the most expensive transactions the product can make are sent wrapped at today's price: a treasury whose two rules each hold the most signers a rule allows, and a payout to eight new payees",
  async () => {
    const prices = await measurePriceFactor(server, network, TESTNET_READ_SOURCE);
    const MOST = 15;
    const names = Array.from({ length: MOST }, (_, i) => `s${String(i + 1).padStart(2, "0")}`);
    for (const n of names) {
      await carriedOk(["key", "new", n, "--keys-dir", keys, "--passphrase-stdin"], {
        stdin: [PASS],
      });
    }
    const args = [
      "treasury",
      "create",
      "smart",
      "--no-extend",
      "--name",
      "most signers",
      ...names.flatMap((n) => ["--signer", n]),
      "--governance-threshold",
      "2",
      "--payout-threshold",
      "2",
      "--limit",
      "1000",
      "--key",
      "payer-plain",
      "--passphrase-stdin",
      "--same-passphrase",
      "--keys-dir",
      keys,
      ...where,
    ];
    const opts = { stdin: [PASS], env: WRAPPED.env };
    const plan = await carried([...args, "--json"], opts);
    if (plan.code !== 2)
      throw new Error(`the plan run exited ${plan.code}: ${text(plan).slice(-300)}`);
    const big = await carriedOk([...args, "--expect", codeOf(text(plan))], opts);
    const T = big.account as string;
    const rules = await rulesOf(T);
    if (rules.length !== 2 || rules.some((r) => r.signers.length !== MOST))
      throw new Error(`the rules hold ${rules.map((r) => r.signers.length).join(", ")} signers`);
    type Landed = {
      fee_account: string;
      max_fee: string;
      fee_charged: string;
      fee_bump_transaction?: { hash: string };
      successful: boolean;
    };
    const look = async (hash: string): Promise<Landed> =>
      (await horizon.transactions().transaction(hash).call()) as unknown as Landed;
    const bids: { what: string; bid: bigint; charged: bigint }[] = [];
    for (const st of big.steps as { step: string; txHash: string | null }[]) {
      if (!st.txHash) continue;
      const t = await look(st.txHash);
      if (!t.successful || !t.fee_bump_transaction)
        throw new Error(`${st.step} did not land as a fee-bump`);
      bids.push({ what: st.step, bid: BigInt(t.max_fee), charged: BigInt(t.fee_charged) });
    }
    // The payout chunk: eight payees whose accounts are new (the product pays only to accounts that exist).
    const fresh = Array.from({ length: 8 }, () => Keypair.random());
    await createAccounts(payerPlain, fresh);
    const payees = fresh.map((k) => k.publicKey());
    await sendNative(payerPlain, T, 40n * XLM);
    const a = as("s01");
    const posted = await carriedOk(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        T,
        "--rule",
        String(big.payoutRuleId),
        ...payees.flatMap((p) => ["--payee", `${p}:1`]),
        "--label",
        "most new payees",
        ...a.args,
        "--yes",
      ],
      { stdin: a.stdin },
    );
    const id = posted.id as string;
    for (const who of ["s01", "s02"]) {
      const s = as(who);
      await carriedOk(["approve", id, ...where, ...s.args, "--expect", shortId(id)], {
        stdin: s.stdin,
      });
    }
    const exec = as("payer-plain");
    const ran = await carriedOk(["execute", id, ...where, ...exec.args, "--expect", shortId(id)], {
      stdin: exec.stdin,
      env: WRAPPED.env,
    });
    if (ran.status !== "executed") throw new Error(`the payout ended ${ran.status}`);
    for (const c of (ran.chunks ?? []) as { txHash?: string }[]) {
      if (!c.txHash) continue;
      const t = await look(c.txHash);
      if (!t.successful || !t.fee_bump_transaction)
        throw new Error("the payout was not a fee-bump");
      bids.push({
        what: `payout to ${payees.length} new payees`,
        bid: BigInt(t.max_fee),
        charged: BigInt(t.fee_charged),
      });
    }
    const xlm = (n: bigint): string => (Number(n) / 1e7).toFixed(2);
    const biggest = bids.reduce((m, b) => (b.bid > m.bid ? b : m));
    const table = bids
      .map((b) => `${b.what} bid ${xlm(b.bid)} charged ${xlm(b.charged)}`)
      .join("; ");
    return `at deploy factor ${prices.deploy} and rent factor ${prices.rent}: ${table}; the highest bid is ${xlm(biggest.bid)} XLM (${biggest.what}), ${biggest.bid > MAX_PLAIN_FEE ? "over" : "under"} the plain limit of ${xlm(MAX_PLAIN_FEE)} XLM`;
  },
);

stopPools();
scratch.remove();
finish("a fee-bump when the fee needs one");
