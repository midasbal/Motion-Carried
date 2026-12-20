import { createHorizon, loadClassicAccount } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import {
  carried,
  carriedOk,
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
  network,
  setup,
  step,
} from "./support.js";

/**
 * `carried authority` and `carried drill`, end to end on the test network, through the real
 * `carried` program: a classic 2 of 3 treasury is made with three keys, its authority map is read,
 * the loss of two keys is drilled (governance gone, said plainly), the loss of one key is drilled
 * (recovery possible, a dry run that posts nothing), and the recovery the drill printed is carried
 * out for real by the two remaining keys through the normal govern flow, with a replacement for the
 * lost key so the treasury keeps three signers and the change is not marked critical (a change that
 * leaves every key needed can only be confirmed by typing its id on a terminal). The map and the
 * drill of every key are read again afterwards.
 *
 * What is NOT done through `carried`: funding the one account (the faucet) and creating the account
 * that pays the fee-bumps (the treasury's own key has weight 0 once it is a treasury). Reads of the
 * chain for assertions use the library.
 */
const scratch = scratchDir("authority");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;

const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const as = keystoreAs(keys);
const horizon = createHorizon(network);

/** A real mainnet multisig, read only; the same account the mainnet set examines. */
const MAINNET_ACCOUNT = "GDZDTNUQQMRPLQUCHKJLYSX526K3QNMDWSKJJ5C4RA2Q6T7R56D4ETER";

const bank = await funded("small");
const payer = Keypair.random();
const treasury = bank.publicKey();
const addr: Record<string, string> = {};

async function newKey(name: string): Promise<string> {
  const r = await carriedOk(["key", "new", name, "--keys-dir", keys, "--passphrase-stdin"], {
    stdin: [PASS],
  });
  return r.publicKey as string;
}

/** The signers that count (weight above 0) and the three thresholds, as the chain has them. */
async function onChain(): Promise<{ signers: string[]; thresholds: string }> {
  const a = await loadClassicAccount(horizon, treasury);
  const t = a.thresholds;
  return {
    signers: a.signers
      .filter((s) => s.weight > 0)
      .map((s) => s.key)
      .sort(),
    thresholds: `${t.low}/${t.medium}/${t.high}`,
  };
}

const names = (...n: string[]): string[] => n.map((x) => addr[x] as string).sort();

// ------------------------------------------------------------------ the treasury

await setup(
  "keystore keys: the funded account that becomes the treasury, three signers and a spare",
  async () => {
    await carriedOk(
      ["key", "import", "bank", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
      { stdin: [bank.secret(), PASS] },
    );
    for (const n of ["t1", "t2", "t3", "t4"]) addr[n] = await newKey(n);
    return "5 keys in a throwaway keystore";
  },
);

await setup(
  "create the account that pays the fee-bumps (the library: the treasury's own key stops signing once it is a treasury)",
  async () => explorer(await createAccounts(bank, [payer])),
);

await setup(
  "`carried treasury create classic` makes a 2 of 3 treasury of t1, t2 and t3: payments and signer changes both take weight 2",
  async () => {
    const args = [
      "treasury",
      "create",
      "classic",
      "--key",
      "bank",
      "--signer",
      "t1",
      "--signer",
      "t2",
      "--signer",
      "t3",
      "--medium",
      "2",
      "--high",
      "2",
      "--name",
      "authority drill",
      "--fee",
      "100",
      "--passphrase-stdin",
      "--keys-dir",
      keys,
    ];
    const dry = await carriedOk([...args, "--dry-run"], { stdin: [PASS] });
    const made = await carriedOk([...args, "--expect", String(dry.token)], { stdin: [PASS] });
    const now = await onChain();
    if (now.signers.join() !== names("t1", "t2", "t3").join() || now.thresholds !== "2/2/2")
      throw new Error(`${now.signers.length} signers, thresholds ${now.thresholds}`);
    await allOnChain([made.transaction as string]);
    return `signers t1, t2, t3, thresholds ${now.thresholds}, own key off; ${explorer(made.transaction as string)}`;
  },
);

// ------------------------------------------------------------------ the map

await step(
  "`carried authority` on the treasury says payments need 2 of 3, signer changes need 2 of 3, no key can act alone and no single key's loss stops anything, and prints its honest limits",
  async () => {
    const j = await carriedOk(["authority", treasury, "--keys-dir", keys]);
    const cap = (id: string) => (j.capabilities as Json[]).find((c) => c.id === id);
    for (const id of ["payments", "signers"]) {
      const c = cap(id);
      if (c?.fewest !== 2 || c.groupCount !== 3) throw new Error(`${id}: ${JSON.stringify(c)}`);
      if (c.aloneKeys.length !== 0 || c.lossStopsKeys.length !== 0)
        throw new Error(`${id} has a key alone or a key that stops it`);
    }
    if (j.aloneKeys.length !== 0 || j.lossStops.length !== 0)
      throw new Error("a single key is named in the summary");
    const approving = (j.signers as Json[]).filter((s) => s.canApprove).map((s) => s.address);
    if (approving.sort().join() !== names("t1", "t2", "t3").join())
      throw new Error(`signers ${approving}`);
    const words = await carried(["authority", treasury, "--keys-dir", keys]);
    if (words.code !== 0 || !/It cannot know who holds which key/.test(words.stdout))
      throw new Error(`the text: ${text(words).slice(-300)}`);
    if (!/key \d {2}t[123] G/.test(words.stdout))
      throw new Error("the keystore names are not used");
    return `payments and signer changes: fewest ${cap("payments")?.fewest}, ${cap("payments")?.groupCount} groups; no key alone, no key whose loss stops anything; the text names the keys by keystore name and prints the limits`;
  },
  { retry: "read-only" },
);

// ------------------------------------------------------------------ the drills

await step(
  "drilling the loss of two of the three keys says governance is gone and the treasury cannot be changed again, with no draft and no command",
  async () => {
    const j = await carriedOk([
      "drill",
      treasury,
      "--lose",
      "t1",
      "--lose",
      "t2",
      "--keys-dir",
      keys,
    ]);
    if (j.recovery.possible !== false) throw new Error("recovery is said to be possible");
    if (j.draft !== undefined || (j.commands as string[]).length !== 0)
      throw new Error("a draft or a command was offered");
    for (const id of ["payments", "signers"])
      if (!(j.gone as string[]).includes(id)) throw new Error(`${id} is not gone: ${j.gone}`);
    const summary = (j.summary as string[]).join(" ");
    if (!/cannot be changed again/.test(summary)) throw new Error(summary);
    return `recovery possible: ${j.recovery.possible}; gone: ${(j.gone as string[]).join(", ")}; "${j.recovery.reason}"`;
  },
  { retry: "read-only" },
);

await step(
  "drilling the loss of one key says recovery is possible and drafts the removal of exactly that key as a dry run: the chain is unchanged and no proposal is open",
  async () => {
    const before = await onChain();
    const j = await carriedOk(["drill", treasury, "--lose", "t1", "--keys-dir", keys]);
    if (j.recovery.possible !== true) throw new Error(j.recovery.reason);
    const removes = j.draft?.classic?.removeSigners as string[] | undefined;
    if (j.draft?.status !== "ready" || removes?.join() !== addr.t1)
      throw new Error(JSON.stringify(j.draft));
    if ((j.draft.classic.addSigners as unknown[]).length !== 0)
      throw new Error("a signer is added");
    const after = await onChain();
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("the chain changed");
    const open = await carriedOk(["slots", ...where, "--treasury", treasury]);
    if ((open.slots as unknown[]).length !== 0) throw new Error("a proposal was posted");
    return `recovery possible; the draft removes ${addr.t1} only, critical ${j.draft.critical} (the two left would all be needed); the chain still has ${after.signers.length} signers at ${after.thresholds} and no proposal is open`;
  },
  { retry: "read-only" },
);

// ------------------------------------------------------------------ the recovery, for real

let recoveryTxs: string[] = [];
await step(
  "the recovery command the drill prints, run as the two remaining keys through the normal flow (proposal, two approvals, execute), replaces the lost key and leaves three signers",
  async () => {
    const j = await carriedOk([
      "drill",
      treasury,
      "--lose",
      "t1",
      "--replace",
      "t4:1",
      "--keys-dir",
      keys,
    ]);
    const lines = j.commands as string[];
    if (lines.length !== 1 || j.draft.critical !== false)
      throw new Error(`commands ${lines.length}, critical ${j.draft?.critical}`);
    const words = (lines[0] as string).split(" ");
    if (words[0] !== "carried" || words.slice(-2).join(" ") !== "--key NAME")
      throw new Error(lines[0]);
    const change = words.slice(1, -2);
    const a = as("t2");
    const dry = await carriedOk([...change, "--fee", "100", ...where, "--dry-run"]);
    const posted = await carriedOk(
      [...change, "--fee", "100", ...where, ...a.args, "--expect", dry.changeId as string],
      { stdin: a.stdin },
    );
    const id = posted.id as string;
    for (const who of ["t2", "t3"]) {
      const w = as(who);
      await carriedOk(["approve", id, ...where, ...w.args, "--expect", shortId(id)], {
        stdin: w.stdin,
      });
    }
    const ran = await carriedOk(["execute", id, ...where, "--key-stdin", "--expect", shortId(id)], {
      stdin: [payer.secret()],
    });
    if (ran.status !== "executed") throw new Error(`the change ended ${ran.status}`);
    recoveryTxs = txsOf(ran);
    await allOnChain(recoveryTxs);
    const now = await onChain();
    if (now.signers.join() !== names("t2", "t3", "t4").join() || now.thresholds !== "2/2/2")
      throw new Error(`${now.signers.join(" ")} at ${now.thresholds}`);
    return `printed: ${lines[0]}; t2 and t3 approved, the chain has t2, t3 and t4 and not t1, thresholds ${now.thresholds}; ${links(recoveryTxs)}`;
  },
);

await step(
  "`carried authority` after the recovery names the two remaining keys and the replacement, and still no key acts alone or stops anything",
  async () => {
    const j = await carriedOk(["authority", treasury, "--keys-dir", keys]);
    const approving = (j.signers as Json[]).filter((s) => s.canApprove).map((s) => s.address);
    if (approving.sort().join() !== names("t2", "t3", "t4").join())
      throw new Error(`signers ${approving}`);
    if (approving.includes(addr.t1)) throw new Error("the lost key is still a signer");
    if (j.aloneKeys.length !== 0 || j.lossStops.length !== 0)
      throw new Error("a single key matters alone");
    return "signers t2, t3 and t4, the lost t1 gone; no key alone, no key whose loss stops anything";
  },
  { retry: "read-only" },
);

await step(
  "`carried drill --each` on the repaired treasury lists every key and finds none whose loss alone stops or freezes anything",
  async () => {
    const j = await carriedOk(["drill", treasury, "--each", "--keys-dir", keys]);
    const rows = (j.rows as Json[]).filter(
      (r) => addr.t2 === r.id || addr.t3 === r.id || addr.t4 === r.id,
    );
    if (rows.length !== 3) throw new Error(`${rows.length} rows for the three keys`);
    if (j.stoppers.length !== 0 || j.freezers.length !== 0)
      throw new Error(`stoppers ${j.stoppers}, freezers ${j.freezers}`);
    if (!rows.every((r) => r.recoveryPossible === true))
      throw new Error("a key's loss ends recovery");
    return "3 keys drilled in turn: each can be lost and the other two can still repair the treasury";
  },
  { retry: "read-only" },
);

await step(
  "`carried authority` reads a real mainnet multisig: read only, no key and no pool",
  async () => {
    const j = await carriedOk(["authority", MAINNET_ACCOUNT, "--network", "mainnet"]);
    if (j.network !== "mainnet" || j.kind !== "classic") throw new Error(`${j.network} ${j.kind}`);
    const approving = (j.signers as Json[]).filter((s) => s.canApprove).length;
    if (approving < 2 || (j.capabilities as unknown[]).length !== 3)
      throw new Error(`${approving} signers that can approve`);
    return `${MAINNET_ACCOUNT}: ${approving} signers that can approve, ${(j.capabilities as unknown[]).length} capabilities mapped, thresholds ${(j.thresholds as Json[]).map((t) => t.required).join("/")}`;
  },
  { retry: "read-only" },
);

stopPools();
scratch.remove();
finish("authority map and signer-loss drill");
