import { addClassicSigner, createHorizon, loadClassicAccount } from "@motion-carried/core";
import { Account, type Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  carried,
  carriedOk,
  carriedRefused,
  type Json,
  keystoreAs,
  LIVE_PASSPHRASE,
  txsOf,
} from "./carried-driver.js";
import { shortId } from "./checks.js";
import { startPool, stopPools } from "./localpool.js";
import { scratchDir } from "./scratch.js";
import { submitClassic } from "./submit.js";
import {
  allOnChain,
  explorer,
  finish,
  funded,
  links,
  network,
  refusal,
  setup,
  step,
} from "./support.js";

/**
 * `carried check ADDRESS --fix`, end to end on the test network, through the real `carried` program:
 * an account made with a weak structure (its own key still counting next to three keys, so one key
 * can pay and one signer can use up the next sequence number) is checked, the fixes are listed and
 * previewed, then fixed through the product: proposed, approved by the signers and executed, and
 * the check read again shows the finding gone and the thresholds on the chain are as planned.
 *
 * What is NOT done through `carried`: funding the two accounts (the faucet) and giving them their
 * weak signer sets, which the product has no command to make weak on purpose. Those use throwaway
 * funded keys held only in this process. Reads of the chain for assertions use the library.
 */
const scratch = scratchDir("checkfix");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
/** A locked token issuer on mainnet, read only (no one can sign for it); a constant here so this set does not import a script. */
const LOCKED_ISSUER = "GDSTRSHXHGJ7ZIVRBXEYE5Q74XUVCUSEKEBR7UCHEUUEK72N7I7KJ6JH";

const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const as = keystoreAs(keys);
const horizon = createHorizon(network);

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
  const base = ["check", account.publicKey(), "--fix", which, "--fee", "100", ...where];
  const dry = await carriedOk([...base, "--dry-run"]);
  const a = as(approvers[0] as string);
  const posted = await carriedOk([...base, ...a.args, "--expect", dry.changeId as string], {
    stdin: a.stdin,
  });
  const id = posted.id as string;
  for (const who of approvers) {
    const w = as(who);
    await carriedOk(["approve", id, ...where, ...w.args, "--expect", shortId(id)], {
      stdin: w.stdin,
    });
  }
  const ran = await carriedOk(["execute", id, ...where, "--key-stdin", "--expect", shortId(id)], {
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
  const r = await carriedOk(["check", address]);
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

// ------------------------------------------------------------------ the check and the list of fixes

await step(
  "`carried check` on the weak account shows its findings, and `--fix` lists the fixes with a number and the change in words, nothing posted",
  async () => {
    const x = await carriedOk(["check", weakId]);
    const codes = (x.findings as { code: string }[]).map((f) => f.code);
    for (const want of ["master-key-active", "single-key-controls", "one-key-can-invalidate"]) {
      if (!codes.includes(want)) throw new Error(`the check does not show ${want}: ${codes}`);
    }
    if (x.fixable !== 3) throw new Error(`fixable ${x.fixable}`);
    const list = await carriedOk(["check", weakId, "--fix"]);
    const kinds = (
      list.fixes as { kind: string; number: number; status: string; steps: string[] }[]
    ).map((f) => `${f.number}:${f.kind}:${f.status}`);
    // The three signer keys have no account of their own on the ledger: each is a note with the
    // command that removes it, never a numbered fix.
    if (kinds.join(" ") !== "1:master:ready 2:alone:ready 3:low:ready")
      throw new Error(`the list is ${kinds}`);
    const notes = (list.needsPerson as { code: string }[]).filter(
      (n) => n.code === "signer-without-account",
    ).length;
    if (notes !== 3) throw new Error(`${notes} notes about signers without an account`);
    if (list.all?.status !== "ready") throw new Error("no combined fix");
    const words = (list.fixes[0].steps as string[]).join(" ");
    if (!/own key weight from 1 to 0/.test(words)) throw new Error(`fix 1 says: ${words}`);
    await nothingOpen(weakId);
    return `${codes.length} findings (${[...new Set(codes)].join(", ")}); fixes ${kinds.join(", ")} and all; fix 1: ${words}`;
  },
  { retry: "read-only" },
);

await step(
  "`--fix 1 --dry-run` shows the govern preview (the weight that must approve, the sequence number, the thresholds after) and posts nothing",
  async () => {
    const dry = await carriedOk(["check", weakId, "--fix", "1", "--dry-run", ...where]);
    if (dry.dryRun !== true || !/^[0-9a-f]{12}$/.test(dry.changeId)) throw new Error("no preview");
    if (dry.critical !== false) throw new Error("the first fix is critical");
    const t = dry.after.thresholds;
    if (t.low !== 1 || t.medium !== 1 || t.high !== 2) throw new Error(JSON.stringify(t));
    if (dry.authorization.required !== 2) throw new Error("the high threshold is not 2");
    const next = BigInt((await loadClassicAccount(horizon, weakId)).sequence) + 1n;
    if (String(dry.sequence) !== String(next))
      throw new Error(`the preview takes sequence ${dry.sequence}, the next one is ${next}`);
    await nothingOpen(weakId);
    return `change ${dry.changeId} takes sequence ${dry.sequence}, needs weight ${dry.authorization.required}, thresholds stay ${t.low}/${t.medium}/${t.high}`;
  },
  { retry: "read-only" },
);

// ------------------------------------------------------------------ the real fixes

await step(
  "fix 1 through the product: proposed with the change id, approved by two signers, executed; the check then shows the account's own key gone and the chain agrees",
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
    const list = await carriedOk(["check", weakId, "--fix"]);
    const kinds = (list.fixes as { kind: string }[]).map((f) => f.kind).join(" ");
    if (kinds !== "alone low") throw new Error(`the fixes left are ${kinds}`);
    const r = await fixThrough(weak, lock, "all", ["s2", "s3"]);
    if (r.dry.operations.length !== 1) throw new Error("not one transaction");
    await allOnChain(r.txs);
    const after = await loadClassicAccount(horizon, weakId);
    const t = after.thresholds;
    if (t.low !== 2 || t.medium !== 2 || t.high !== 2) throw new Error(JSON.stringify(t));
    if (r.txs.length !== 1) throw new Error(`${r.txs.length} transactions`);
    if (after.signers.some((s) => s.weight >= t.low))
      throw new Error("a single key still reaches a threshold on the chain");
    const x = await carriedOk(["check", weakId]);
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
  "a fix that would lock the account is listed as refused with the planner's reason, and choosing it with `--dry-run` is refused with that reason and posts nothing",
  async () => {
    const lockId = lock.publicKey();
    const list = await carriedOk(["check", lockId, "--fix"]);
    const own = (list.fixes as { kind: string; status: string; reasons: string[] }[]).find(
      (f) => f.kind === "master",
    );
    if (own?.status !== "refused") throw new Error(`the master fix is ${own?.status}`);
    if (!/nobody could ever sign a payment/.test(own.reasons.join(" ")))
      throw new Error(`the list gives no reason: ${own.reasons}`);
    const r = await carriedRefused(["check", lockId, "--fix", "1", ...where, "--dry-run"]);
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
  "`--fix` on mainnet is refused: mainnet is read only (the plain check still works there)",
  async () => {
    const plain = await carriedOk(["check", LOCKED_ISSUER, "--network", "mainnet"]);
    if (plain.network !== "mainnet" || plain.account !== LOCKED_ISSUER)
      throw new Error("the plain check did not read the mainnet account");
    const r = await carried(["check", weakId, "--fix", "--network", "mainnet", "--json"]);
    if (r.code === 0) return;
    throw new Error((r.json.error as { message: string }).message);
  },
  /--fix is not available on the mainnet/,
);

stopPools();
scratch.remove();
finish("check fixes");
