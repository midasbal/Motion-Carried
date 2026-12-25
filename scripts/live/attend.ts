import { Keypair } from "@stellar/stellar-sdk";
import { sleep } from "./browser.js";
import { carried, carriedOk, keystoreAs, LIVE_PASSPHRASE, text } from "./carried-driver.js";
import { startPool, stopPools } from "./localpool.js";
import { scratchDir } from "./scratch.js";
import {
  createAccounts,
  creationXlm,
  explorer,
  finish,
  funded,
  nativeBalance,
  noteFaucetCall,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * What needs attention, and running a proposal once it is ready, on the test network against a
 * local pool: a smart treasury of three keys that needs two approvals is created, one payout waits
 * for its second approval while `carried run --when-ready` waits for it in another process.
 */

const TITLE = "attention and run when ready";
const scratch = scratchDir("attend");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const as = keystoreAs(keys);
const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];

const funder = await funded("standard");
const deployer = Keypair.random();
const payee = Keypair.random();
const addresses: Record<string, string> = {};

let treasury = "";
let payoutRule = 0;
let first = "";

const need = <T>(value: T | "", what: string): T => {
  if (value === "") throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

await setup("three keys, a deployer and a payee", async () => {
  for (const name of ["alice", "bob", "carol"]) {
    const made = await carriedOk(["key", "new", name, "--keys-dir", keys, "--passphrase-stdin"], {
      stdin: [PASS],
    });
    addresses[name] = made.publicKey as string;
  }
  await createAccounts(funder, [deployer], await creationXlm(funder));
  await carriedOk(
    ["key", "import", "deployer", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
    { stdin: [deployer.secret(), PASS] },
  );
  return explorer(await createAccounts(funder, [payee]));
});

await setup(
  "a smart treasury of the three keys needs two approvals, and the faucet funds it",
  async () => {
    const args = [
      "treasury",
      "create",
      "smart",
      "--no-extend",
      ...where,
      "--name",
      "attention",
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
      "deployer",
      "--passphrase-stdin",
      "--keys-dir",
      keys,
    ];
    const plan = await carried([...args, "--json"], { stdin: [PASS] });
    const code = /--expect (\S+)/.exec(`${plan.stdout}${plan.stderr}`)?.[1];
    if (plan.code !== 2 || !code) throw new Error(`the plan run exited ${plan.code}`);
    const made = await carriedOk([...args, "--expect", code], { stdin: [PASS, PASS, PASS] });
    treasury = made.account as string;
    payoutRule = made.payoutRuleId as number;
    const faucet = await fetch(`https://friendbot.stellar.org/?addr=${treasury}`);
    noteFaucetCall();
    if (!faucet.ok) throw new Error(`the faucet answered ${faucet.status} for the treasury`);
    return treasury;
  },
);

/** A payout of 1 XLM proposed and approved by alice alone. */
async function proposedOnce(label: string): Promise<string> {
  const alice = as("alice");
  const made = await carriedOk(
    [
      "propose",
      "smart",
      ...where,
      "--treasury",
      need(treasury, "the treasury"),
      "--rule",
      String(payoutRule),
      "--payee",
      `${payee.publicKey()}:1`,
      "--label",
      label,
      ...alice.args,
      "--yes",
    ],
    { stdin: alice.stdin },
  );
  const id = made.id as string;
  await carriedOk(["approve", id, ...where, ...alice.args, "--expect", id.slice(0, 12)], {
    stdin: alice.stdin,
  });
  return id;
}

await setup("a payout of 1 XLM is proposed and has one approval", async () => {
  first = await proposedOnce("attention first");
  return first.slice(0, 12);
});

interface Item {
  readonly kind: string;
  readonly text: string;
  readonly yours?: boolean;
}

const attentionFor = async (key: string) => {
  const run = await carried([
    "attention",
    need(treasury, "the treasury"),
    ...where,
    "--key",
    key,
    "--keys-dir",
    keys,
    "--exit-code",
    "--json",
  ]);
  return {
    code: run.code,
    items: (run.json.items ?? []) as Item[],
    notChecked: (run.json.notChecked ?? []) as string[],
  };
};

await step(
  "`carried attention` names the waiting payout and who has not approved it, marks it for a signer who has not, and exits 5",
  async () => {
    const bob = await attentionFor("bob");
    const alice = await attentionFor("alice");
    const waiting = bob.items.find((i) => i.kind === "approve");
    const problems = [
      bob.code === 5 ? "" : `exit ${bob.code}`,
      bob.notChecked.length === 0 ? "" : `not checked: ${bob.notChecked.join("; ")}`,
      waiting?.text.startsWith(`${first.slice(0, 12)} `) ? "" : "not the waiting payout",
      waiting?.yours === true ? "" : "not marked for bob",
      waiting?.text.includes("1 of 2 approvals") ? "" : "no count",
      ["bob", "carol"].every((n) => waiting?.text.includes(addresses[n] as string))
        ? ""
        : "a signer who has not approved is not named",
      waiting?.text.includes(addresses.alice as string) ? "alice is named as missing" : "",
      alice.items.some((i) => i.yours) ? "marked for alice, who has approved" : "",
    ].filter((x) => x !== "");
    if (problems.length > 0) throw new Error(`${problems.join(", ")}: ${waiting?.text ?? "none"}`);
    return `${waiting?.text.slice(0, 160)}; ${bob.items.length} items in all`;
  },
);

await step(
  "`carried run --when-ready` waits, sees the second approval given from another process, and executes: the payee gets exactly 1 XLM",
  async () => {
    const id = need<string>(first, "the proposal");
    const before = await nativeBalance(payee.publicKey());
    const payer = as("deployer");
    const running = carried(
      [
        "run",
        id,
        "--when-ready",
        ...where,
        ...payer.args,
        "--expect",
        id.slice(0, 12),
        "--every",
        "3",
        "--timeout",
        "240",
        "--json",
      ],
      { stdin: payer.stdin, timeoutMs: 300_000 },
    );
    await sleep(12_000);
    const bob = as("bob");
    await carriedOk(["approve", id, ...where, ...bob.args, "--expect", id.slice(0, 12)], {
      stdin: bob.stdin,
    });
    const run = await running;
    if (run.code !== 0 || run.json.status !== "executed") {
      throw new Error(`exit ${run.code}: ${text(run).slice(-400)}`);
    }
    if (!/Not ready: chunk 1 has 1 of 2 approvals/.test(run.stderr)) {
      throw new Error("it did not say what it was waiting for");
    }
    const got = (await nativeBalance(payee.publicKey())) - before;
    if (got !== XLM) throw new Error(`the payee received ${got} stroops, not 1 XLM`);
    const hash = (run.json.chunks as { txHash?: string }[])[0]?.txHash ?? "";
    return `waited for the second approval, then ${explorer(hash)}; the payee's balance rose by exactly 1 XLM`;
  },
);

await step(
  "`carried run --when-ready` gives up at its time limit on a payout that lacks an approval, sends nothing, and says why",
  async () => {
    const id = await proposedOnce("attention second");
    const before = await nativeBalance(payee.publicKey());
    const payer = as("deployer");
    const run = await carried(
      [
        "run",
        id,
        "--when-ready",
        ...where,
        ...payer.args,
        "--expect",
        id.slice(0, 12),
        "--every",
        "2",
        "--timeout",
        "6",
        "--json",
      ],
      { stdin: payer.stdin },
    );
    if (run.code !== 1 || run.json.outcome !== "timeout") {
      throw new Error(`exit ${run.code}: ${text(run).slice(-400)}`);
    }
    if (!/chunk 1 has 1 of 2 approvals/.test(String(run.json.why))) {
      throw new Error(`it did not say why: ${run.json.why}`);
    }
    if ((await nativeBalance(payee.publicKey())) !== before) throw new Error("money moved");
    const left = await attentionFor("carol");
    if (!left.items.some((i) => i.kind === "approve" && i.yours)) {
      throw new Error("attention does not list the payout for carol");
    }
    return `exit 1, "${String(run.json.why).slice(0, 100)}"; attention still lists it for carol`;
  },
);

stopPools();
scratch.remove();
finish(TITLE);
