import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addClassicSigner, createHorizon, loadClassicAccount } from "@motion-carried/core";
import { Account, type Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { carried, carriedOk, carriedRefused, type Json } from "./carried-driver.js";
import { startPool, stopPools } from "./localpool.js";
import {
  explorer,
  finish,
  funded,
  network,
  refusal,
  server,
  setup,
  step,
  submitClassic,
} from "./support.js";

/**
 * `carried xray ADDRESS --fix`, end to end on the test network, through the real `carried` program:
 * an account made with a weak structure (its own key still counting next to three keys, so one key
 * can pay and one signer can use up the next sequence number) is X-rayed, the fixes are listed and
 * previewed, then fixed through the product: proposed, approved by the signers and executed, and
 * the X-ray read again shows the finding gone and the thresholds on the chain are as planned.
 *
 * What is NOT done through `carried`: funding the two accounts (the faucet) and giving them their
 * weak signer sets, which the product has no command to make weak on purpose. Those use throwaway
 * funded keys held only in this process. Reads of the chain for assertions use the library.
 */
const scratch = mkdtempSync(join(tmpdir(), "carried-xrayfix-"));
const keys = join(scratch, "keys");
process.env.CARRIED_PAYEES_DIR = join(scratch, "payees");
process.env.CARRIED_STATE_DIR = join(scratch, "state");
const PASS = "live check passphrase";

const pool = await startPool(scratch);
const where = ["--pool", pool.url];
const as = (name: string): { args: string[]; stdin: string[] } => ({
  args: ["--key", name, "--passphrase-stdin", "--keys-dir", keys],
  stdin: [PASS],
});
const horizon = createHorizon(network);
const short = (id: string): string => id.slice(0, 12);
const links = (hashes: readonly string[]): string => hashes.map(explorer).join(" ");
const txsOf = (j: Json): string[] =>
  ((j.chunks ?? []) as { txHash?: string }[]).map((c) => c.txHash ?? "").filter((h) => h !== "");

async function newKey(name: string): Promise<string> {
  const r = await carriedOk(["key", "new", name, "--keys-dir", keys, "--passphrase-stdin"], {
    stdin: [PASS],
  });
  return r.publicKey as string;
}

/** Give an account its signers and thresholds in one transaction signed by its own key. */
async function shape(
  account: Keypair,
  signers: readonly (readonly [string, number])[],
  t: readonly [number, number, number],
  master?: number,
): Promise<string> {
  const info = await loadClassicAccount(horizon, account.publicKey());
  const b = new TransactionBuilder(new Account(account.publicKey(), info.sequence), {
    fee: "1000",
    networkPassphrase: network.passphrase,
  });
  for (const [key, weight] of signers) b.addOperation(addClassicSigner(key, weight));
  b.addOperation(
    Operation.setOptions({
      ...(master === undefined ? {} : { masterWeight: master }),
      lowThreshold: t[0],
      medThreshold: t[1],
      highThreshold: t[2],
    }),
  );
  const tx = b.setTimeout(120).build();
  tx.sign(account);
  return (await submitClassic(horizon, tx)).hash;
}

/**
 * The fix from the dry run to the chain: preview, proposal, approvals, execution. The fee-bump is
 * paid by `payer`, a funded account other than the treasury: once the treasury's own key has weight 0
 * it can no longer authorize a fee-bump for the treasury (seen: tx_bad_auth).
 */
async function fixThrough(
  account: Keypair,
  payer: Keypair,
  which: string,
  approvers: readonly string[],
): Promise<{ dry: Json; id: string; txs: string[] }> {
  const base = ["xray", account.publicKey(), "--fix", which, ...where];
  const dry = await carriedOk([...base, "--dry-run"]);
  const a = as(approvers[0] as string);
  const posted = await carriedOk([...base, ...a.args, "--expect", dry.changeId as string], {
    stdin: a.stdin,
  });
  const id = posted.id as string;
  for (const who of approvers) {
    const w = as(who);
    await carriedOk(["approve", id, ...where, ...w.args, "--expect", short(id)], {
      stdin: w.stdin,
    });
  }
  const ran = await carriedOk(["execute", id, ...where, "--key-stdin", "--expect", short(id)], {
    stdin: [payer.secret()],
  });
  if (ran.status !== "executed") throw new Error(`the fix ended ${ran.status}`);
  return { dry, id, txs: txsOf(ran) };
}

/** No proposal of the account is open in the pool: the command only previewed. */
async function nothingOpen(account: string): Promise<void> {
  const r = await carriedOk(["slots", ...where, "--treasury", account]);
  if ((r.slots as unknown[]).length !== 0) throw new Error("a proposal was posted");
}

async function codesOf(address: string): Promise<string[]> {
  const r = await carriedOk(["xray", address]);
  return (r.findings as { code: string }[]).map((f) => f.code);
}

// ------------------------------------------------------------------ the accounts and the keys

const weak = await funded("small");
const lock = await funded("small");
const addr: Record<string, string> = {};
await setup("keystore keys for the signers", async () => {
  for (const n of ["s1", "s2", "s3", "s4"]) addr[n] = await newKey(n);
  return "4 keys in a throwaway keystore";
});
let weakTx = "";
await setup(
  "give the weak account its signers: its own key at weight 1 and three keys at weight 1, thresholds 1, 1, 2 (library, no carried command makes a weak account on purpose)",
  async () => {
    weakTx = await shape(
      weak,
      [
        [addr.s1 as string, 1],
        [addr.s2 as string, 1],
        [addr.s3 as string, 1],
      ],
      [1, 1, 2],
    );
    return explorer(weakTx);
  },
);
await setup(
  "give the second account an own key of weight 2 beside one key of weight 1, thresholds 1, 2, 2",
  async () => {
    const tx = await shape(lock, [[addr.s4 as string, 1]], [1, 2, 2], 2);
    return explorer(tx);
  },
);
const weakId = weak.publicKey();

// ------------------------------------------------------------------ the X-ray and the list of fixes

await step(
  "`carried xray` on the weak account shows its findings, and `--fix` lists the fixes with a number and the change in words, nothing posted",
  async () => {
    const x = await carriedOk(["xray", weakId]);
    const codes = (x.findings as { code: string }[]).map((f) => f.code);
    for (const want of ["master-key-active", "single-key-controls", "one-key-can-invalidate"]) {
      if (!codes.includes(want)) throw new Error(`the X-ray does not show ${want}: ${codes}`);
    }
    if (x.fixable !== 3) throw new Error(`fixable ${x.fixable}`);
    const list = await carriedOk(["xray", weakId, "--fix"]);
    const kinds = (
      list.fixes as { kind: string; number: number; status: string; steps: string[] }[]
    ).map((f) => `${f.number}:${f.kind}:${f.status}`);
    // The three signer keys have no account of their own on the ledger, so each also gets an optional
    // removal (numbered after the others, never part of `all`).
    const dead = kinds.filter((k) => k.includes(":dead:")).length;
    if (
      kinds.filter((k) => !k.includes(":dead:")).join(" ") !==
      "1:master:ready 2:alone:ready 3:low:ready"
    )
      throw new Error(`the list is ${kinds}`);
    if (dead !== 3) throw new Error(`${dead} optional removals of signers without an account`);
    if (list.all?.status !== "ready") throw new Error("no combined fix");
    const words = (list.fixes[0].steps as string[]).join(" ");
    if (!/own key weight from 1 to 0/.test(words)) throw new Error(`fix 1 says: ${words}`);
    await nothingOpen(weakId);
    return `${codes.length} findings (${[...new Set(codes)].join(", ")}); fixes ${kinds.join(", ")} and all; fix 1: ${words}`;
  },
  { retry: "read-only" },
);

await step(
  "`--fix 1 --dry-run` shows the whole govern preview (who must approve, the sequence number, the thresholds after) and posts nothing",
  async () => {
    const dry = await carriedOk(["xray", weakId, "--fix", "1", "--dry-run", ...where]);
    if (dry.dryRun !== true || !/^[0-9a-f]{12}$/.test(dry.changeId)) throw new Error("no preview");
    if (dry.critical !== false) throw new Error("the first fix is critical");
    const t = dry.after.thresholds;
    if (t.low !== 1 || t.medium !== 1 || t.high !== 2) throw new Error(JSON.stringify(t));
    if (dry.authorization.required !== 2) throw new Error("the high threshold is not 2");
    return `change ${dry.changeId} takes sequence ${dry.sequence}, needs weight ${dry.authorization.required}, thresholds stay ${t.low}/${t.medium}/${t.high}`;
  },
  { retry: "read-only" },
);

// ------------------------------------------------------------------ the real fixes

await step(
  "fix 1 through the product: proposed with the change id, approved by two signers, executed; the X-ray then shows the account's own key gone and the chain agrees",
  async () => {
    const r = await fixThrough(weak, lock, "1", ["s1", "s2"]);
    await allOnChain(r.txs);
    const after = await loadClassicAccount(horizon, weakId);
    const own = after.signers.find((s) => s.key === weakId);
    if (own && own.weight > 0) throw new Error(`the own key still has weight ${own.weight}`);
    const codes = await codesOf(weakId);
    if (codes.includes("master-key-active")) throw new Error("the finding is still there");
    return `own key weight 0, thresholds ${after.thresholds.low}/${after.thresholds.medium}/${after.thresholds.high}, findings now: ${[...new Set(codes)].join(", ")}; ${links(r.txs)}`;
  },
);

await step(
  "`--fix all` combines the remaining fixes into one transaction: after it no single key decides alone and one signer cannot use up the sequence number; thresholds on chain 2/2/2",
  async () => {
    const list = await carriedOk(["xray", weakId, "--fix"]);
    const kinds = (list.fixes as { kind: string }[])
      .map((f) => f.kind)
      .filter((k) => k !== "dead")
      .join(" ");
    if (kinds !== "alone low") throw new Error(`the fixes left are ${kinds}`);
    const r = await fixThrough(weak, lock, "all", ["s2", "s3"]);
    if (r.dry.operations.length !== 1) throw new Error("not one transaction");
    await allOnChain(r.txs);
    const after = await loadClassicAccount(horizon, weakId);
    const t = after.thresholds;
    if (t.low !== 2 || t.medium !== 2 || t.high !== 2) throw new Error(JSON.stringify(t));
    const x = await carriedOk(["xray", weakId]);
    const findings = x.findings as { code: string; severity: string }[];
    const left = findings.filter(
      (f) =>
        f.code === "single-key-controls" ||
        (f.code === "one-key-can-invalidate" && f.severity === "warning"),
    );
    if (left.length > 0) throw new Error(`still there: ${left.map((f) => f.code)}`);
    if (x.fixable !== 0) throw new Error(`${x.fixable} fixes are still offered`);
    return `thresholds ${t.low}/${t.medium}/${t.high}, findings now: ${findings.map((f) => `${f.severity} ${f.code}`).join(", ")}; ${links(r.txs)}`;
  },
);

// ------------------------------------------------------------------ refusals

await step(
  "a fix that would lock the account is listed as refused with the planner's reason, and choosing it creates nothing",
  async () => {
    const lockId = lock.publicKey();
    const list = await carriedOk(["xray", lockId, "--fix"]);
    const own = (list.fixes as { kind: string; status: string }[]).find((f) => f.kind === "master");
    if (own?.status !== "refused") throw new Error(`the master fix is ${own?.status}`);
    const r = await carriedRefused(["xray", lockId, "--fix", "1", ...where, "--dry-run"]);
    if (
      !/Refused, nothing was created/.test(r.message) ||
      !/nobody could ever sign a payment/.test(r.message)
    )
      throw new Error(r.message);
    await nothingOpen(lockId);
    return `refused: ${r.message.replaceAll("\n", " ").slice(0, 170)}`;
  },
  { retry: "read-only" },
);

await refusal(
  "`--fix` on mainnet is refused: mainnet is read only (the plain X-ray still works there)",
  async () => {
    const r = await carried(["xray", weakId, "--fix", "--network", "mainnet", "--json"]);
    if (r.code === 0) return;
    throw new Error((r.json.error as { message: string }).message);
  },
  /--fix is not available on the mainnet/,
);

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

stopPools();
rmSync(scratch, { recursive: true, force: true });
finish("X-ray fixes");
