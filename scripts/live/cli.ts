import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import {
  TESTNET_CONTRACTS as C,
  createClassicProposal,
  createHorizon,
  ed25519Signer,
  exportBundle,
  isClassicChunk,
  loadClassicAccount,
  PoolClient,
  readSmartState,
  setupSafeTreasury,
  signProposer,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  toHex,
} from "@motion-carried/core";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  carried,
  carriedOk,
  carriedRefused,
  carriedTyped,
  keystoreAs,
  LIVE_PASSPHRASE,
} from "./carried-driver.js";
import { startPool, stopPools } from "./localpool.js";
import { cliMain, digestCheckBinary } from "./repo.js";
import { scratchDir } from "./scratch.js";
import { submitClassic } from "./submit.js";
import {
  allOnChain,
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";
import {
  digestBuilt,
  namespaceMissing,
  requireShell,
  requireTerminal,
  skipForTooling,
} from "./tooling.js";

/**
 * The command line, end to end: the real `carried` program, as separate processes, against a pool
 * started here, on the test network. Keys live in a keystore made here with `carried key new`;
 * they reach the program on standard input and nowhere else.
 */
const scratch = scratchDir("cli");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;

const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const as = keystoreAs(keys);

// ------------------------------------------------------------------ keys

const signers: Record<string, Keypair> = {
  ann: Keypair.random(),
  ben: Keypair.random(),
  cai: Keypair.random(),
};
await step(
  "keys go into a keystore sealed in files only their owner can read; `carried key new` and `key import` both work",
  async () => {
    for (const [name, kp] of Object.entries(signers)) {
      const r = await carriedOk(
        ["key", "import", name, "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
        {
          stdin: [kp.secret(), PASS],
        },
      );
      if (r.publicKey !== kp.publicKey()) throw new Error("the stored key is not the one given");
    }
    const made = await carriedOk(
      ["key", "new", "outsider", "--keys-dir", keys, "--passphrase-stdin"],
      { stdin: [PASS] },
    );
    if (!made.publicKey) throw new Error("no public key");
    const dir = statSync(keys).mode & 0o777;
    if (dir !== 0o700) throw new Error(`directory mode ${dir.toString(8)}`);
    for (const name of [...Object.keys(signers), "outsider"]) {
      const file = join(keys, `${name}.key`);
      const mode = statSync(file).mode & 0o777;
      if (mode !== 0o600) throw new Error(`${name}.key has mode ${mode.toString(8)}`);
      const text = readFileSync(file, "utf8");
      if (!/scrypt/.test(text) || !/aes-256-gcm/.test(text))
        throw new Error(`${name}.key is not an encrypted key`);
      if (/S[A-Z2-7]{55}/.test(text)) throw new Error(`${name}.key holds a secret in the clear`);
    }
    const list = await carriedOk(["key", "list", "--keys-dir", keys]);
    if (list.keys.length !== 4) throw new Error("the list is wrong");
    return `4 keys, each file mode 600 in a directory of mode ${dir.toString(8)}, scrypt and AES-256-GCM, no secret in the clear`;
  },
);

await step(
  "a secret key on the command line is refused, and so is a wrong passphrase",
  async () => {
    const seed = Keypair.random().secret();
    const a = await carried(["key", "show", "ann", "--keys-dir", keys, "--secret", seed]);
    if (a.code !== 2 || !/--secret does not exist/.test(a.stderr))
      throw new Error(`--secret was not refused (exit ${a.code})`);
    const b = await carried([
      "propose",
      "classic",
      "--treasury",
      signers.ann?.publicKey() as string,
      "--payee",
      `${seed}:1`,
    ]);
    if (b.code !== 2 || !/looks like a secret/.test(b.stderr))
      throw new Error("a seed in an argument was not refused");
    const wrong = await carried(
      ["key", "remove", "outsider", "--keys-dir", keys, "--passphrase-stdin"],
      { stdin: ["not the passphrase"] },
    );
    if (wrong.code === 0 || !/Wrong passphrase/.test(wrong.stderr))
      throw new Error("a wrong passphrase was accepted");
    return "exit 2 for --secret and for a seed in an argument; a wrong passphrase refused";
  },
);

// ------------------------------------------------------------------ treasuries

const funder = await funded("standard");
const payeeA = await funded();
const payeeB = await funded();
const payer = await funded("standard");

let smart = "";
let payoutRule = 0;
await setup("a smart treasury whose three signers are the keystore keys", async () => {
  const keyList = [signers.ann, signers.ben, signers.cai] as Keypair[];
  const r = await setupSafeTreasury(server, network, {
    template: {
      signers: keyList.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
      tokens: [{ contract: C.nativeAsset, label: "XLM", limit: 100n * XLM }],
    },
    deployer: funder,
    approve: ed25519Approver(keyList, C.ed25519Verifier, 3),
  });
  smart = r.account;
  const state = await readSmartState(
    server,
    network,
    smart,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    {},
  );
  payoutRule = (state.rules.find((x) => x.name === "payout XLM") as { id: number }).id;
  const fund = await sendNative(funder, smart, 40n * XLM);
  return `${smart} payout rule ${payoutRule}, funded ${explorer(fund)}`;
});

/** A funded account turned into a 2 of 3 treasury of the three keys. */
async function classicTreasury(): Promise<{ address: string; hash: string }> {
  const t = await funded("small");
  const horizon = createHorizon(network);
  const info = await loadClassicAccount(horizon, t.publicKey());
  const b = new TransactionBuilder(new Account(t.publicKey(), info.sequence), {
    fee: "1000",
    networkPassphrase: network.passphrase,
  });
  for (const k of Object.values(signers))
    b.addOperation(
      Operation.setOptions({ signer: { ed25519PublicKey: k.publicKey(), weight: 1 } }),
    );
  b.addOperation(
    Operation.setOptions({ masterWeight: 0, lowThreshold: 1, medThreshold: 2, highThreshold: 2 }),
  );
  const tx = b.setTimeout(120).build();
  tx.sign(t);
  return { address: t.publicKey(), hash: (await submitClassic(horizon, tx)).hash };
}

let classic = "";
await setup("a classic 2 of 3 treasury with the same three signers", async () => {
  const made = await classicTreasury();
  classic = made.address;
  return `${classic} ${explorer(made.hash)}`;
});

// ------------------------------------------------------------------ smart payout

let smartId = "";
/** The transactions that ran the smart payout, for the claim that reads it back later. */
let smartHashes: string[] = [];
await step(
  "a smart payout goes from `carried propose` to the chain through four separate processes",
  async () => {
    const ann = as("ann");
    const made = await carriedOk(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        smart,
        "--rule",
        String(payoutRule),
        "--payee",
        `${payeeA.publicKey()}:2`,
        "--payee",
        `${payeeB.publicKey()}:3`,
        "--label",
        "cli smart",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    smartId = made.id;
    const ben = as("ben");
    const one = await carriedOk(["approve", smartId, ...where, ...ben.args, "--yes"], {
      stdin: ben.stdin,
    });
    const cai = as("cai");
    const two = await carriedOk(["approve", smartId, ...where, ...cai.args, "--yes"], {
      stdin: cai.stdin,
    });
    if (two.status !== "ready")
      throw new Error(`status ${two.status} after approvals (${one.status} before)`);
    const run = await carriedOk(
      ["execute", smartId, ...where, "--key-stdin", "--expect", smartId.slice(0, 12)],
      { stdin: [payer.secret()] },
    );
    if (run.status !== "executed") throw new Error(`status ${run.status}`);
    const hashes = (run.chunks as { txHash: string }[]).map((c) => c.txHash);
    await allOnChain(hashes);
    smartHashes = hashes;
    return `proposal ${smartId.slice(0, 12)}, ${made.chunkCount} chunks, ${hashes.map(explorer).join(" ")}`;
  },
);

await step(
  "`carried verify` recomputes the executed proposal from the pool's copy and shows the independent check's result",
  async () => {
    const r = await carriedOk(["verify", smartId, ...where]);
    if (!r.ok) throw new Error("verify did not pass");
    const ind = r.independent as { available: boolean; checks: { ok: boolean }[]; failed: number };
    if (ind.failed !== 0 || ind.checks.some((c) => !c.ok))
      throw new Error("the independent implementation disagrees");
    const lines = (r.chunks as { lines: string[] }[]).flatMap((c) => c.lines).join(" ");
    if (
      r.id !== smartId ||
      r.status !== "executed" ||
      !lines.includes(payeeA.publicKey()) ||
      !lines.includes(payeeB.publicKey())
    )
      throw new Error(`not the executed proposal: ${r.id} ${r.status} ${lines}`);
    // Without the Rust binary the claim's second half cannot be checked: say so, never PASS.
    if (!digestBuilt() || !ind.available)
      skipForTooling(
        "the independent Rust check is not built here (run npm run digest:build); the recomputation itself verified",
      );
    if (ind.checks.length === 0) throw new Error("the independent check compared nothing");
    return `verified; the independent Rust check ran ${ind.checks.length} comparisons and agrees`;
  },
  { retry: "read-only" },
);

await step(
  "`carried execute` refuses --yes and an --expect that does not match the proposal, and `carried approve` with no terminal and no flag signs nothing",
  async () => {
    // A proposal that could still run: one that has run has nothing to refuse.
    const ann = as("ann");
    const open = await carriedOk(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        smart,
        "--rule",
        String(payoutRule),
        "--payee",
        `${payeeA.publicKey()}:1`,
        "--label",
        "left open",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const a = await carriedRefused(
      ["execute", open.id as string, ...where, "--key-stdin", "--yes"],
      {
        stdin: [payer.secret()],
      },
    );
    if (!/--yes is not accepted/.test(a.message)) throw new Error(a.message);
    const b = await carriedRefused(
      ["execute", open.id as string, ...where, "--key-stdin", "--expect", "000000000000"],
      { stdin: [payer.secret()] },
    );
    if (!/does not match/.test(b.message)) throw new Error(b.message);
    const c = await carriedRefused(["approve", open.id as string, ...where, "--key-stdin"], {
      stdin: [signers.ann?.secret() as string],
    });
    if (!/There is no terminal to confirm on/.test(c.message)) throw new Error(c.message);
    const after = await carriedOk(["inspect", open.id as string, ...where]);
    const sent = (after.chunks as { txHash?: string }[]).filter((x) => x.txHash);
    if (after.approvers !== 0 || after.status === "executed" || sent.length > 0)
      throw new Error(`after the refusals: ${after.approvers} approvals, ${after.status}`);
    return "--yes refused for execute; a wrong --expect refused; with no terminal and no flag nothing is signed";
  },
);

await step("a key that is not a signer cannot post a proposal", async () => {
  const o = as("outsider");
  const r = await carriedRefused(
    [
      "propose",
      "smart",
      ...where,
      "--treasury",
      smart,
      "--rule",
      String(payoutRule),
      "--payee",
      `${payeeA.publicKey()}:1`,
      ...o.args,
      "--yes",
    ],
    { stdin: o.stdin },
  );
  if (r.code !== "not_a_signer") throw new Error(`${r.code}: ${r.message}`);
  return `${r.code}: ${r.message}`;
});

// ------------------------------------------------------------------ classic payout, offline signing

await step(
  "a classic payout: one signature is made on a machine with no network (bundle out, signature file in)",
  async () => {
    const ann = as("ann");
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payee",
        `${payeeA.publicKey()}:1`,
        "--payee",
        `${payeeB.publicKey()}:2`,
        "--label",
        "cli classic",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const id = made.id as string;
    const file = scratch.path("classic.proposal.json");
    await carriedOk(["export", id, ...where, "--out", file]);
    const sig = scratch.path("ben.sig.json");
    // A new network namespace has no interface: if sign tried to connect, it would fail at once.
    const noNamespace = namespaceMissing();
    const ben = as("ben");
    const argv = ["sign", file, ...ben.args, "--yes", "--out", sig, "--json"];
    const cmd = noNamespace ? process.execPath : "unshare";
    const full = noNamespace ? [cliMain, ...argv] : ["-rn", process.execPath, cliMain, ...argv];
    const run = spawnSync(cmd, full, {
      input: `${ben.stdin.join("\n")}\n`,
      encoding: "utf8",
      env: { ...process.env, ...scratch.env },
    });
    if (run.status !== 0) throw new Error(`sign exited ${run.status}: ${run.stderr || run.stdout}`);
    if (!existsSync(sig)) throw new Error("no signature file");
    const posted = await carriedOk(["approve", id, ...where, "--signature-file", sig, "--yes"]);
    const cai = as("cai");
    const done = await carriedOk(["approve", id, ...where, ...cai.args, "--yes"], {
      stdin: cai.stdin,
    });
    if (done.status !== "ready")
      throw new Error(`status ${done.status} (after the file: ${posted.status})`);
    const run2 = await carriedOk(
      ["execute", id, ...where, "--key-stdin", "--expect", id.slice(0, 12)],
      { stdin: [payer.secret()] },
    );
    if (run2.status !== "executed") throw new Error(`status ${run2.status}`);
    const hashes = (run2.chunks as { txHash: string }[]).map((c) => c.txHash);
    const horizon = createHorizon(network);
    for (const h of hashes) {
      const rec = await horizon.transactions().transaction(h).call();
      if (!rec.successful) throw new Error(`transaction ${h} failed`);
    }
    const summary = `proposal ${id.slice(0, 12)}, ${hashes.map(explorer).join(" ")}`;
    // Without a network namespace nothing stops the sign step from reaching the network, so the
    // "no network" half of the claim is unchecked: report it as skipped, never as passed.
    if (noNamespace) skipForTooling(`${noNamespace}; the rest ran: ${summary}`);
    return `signed inside an empty network namespace; ${summary}`;
  },
);

await step(
  "a revocation of a classic proposal is drafted as a transaction that consumes its sequence number and posted to the pool",
  async () => {
    const ann = as("ann");
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payee",
        `${payeeA.publicKey()}:1`,
        "--label",
        "to revoke",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const id = made.id as string;
    const rev = await carriedOk(
      ["revoke", id, ...where, "--expect", id.slice(0, 12), ...as("ann").args],
      { stdin: as("ann").stdin },
    );
    if (rev.revokes !== id || typeof rev.id !== "string" || rev.id === id)
      throw new Error(`the revocation is not a proposal of its own: ${JSON.stringify(rev)}`);
    // Both as the pool holds them, against the account's sequence number as the chain has it.
    const client = new PoolClient({ baseUrl: pool.url, chain: false });
    const only = async (proposal: string) => {
      const chunk = (await client.fetch(proposal)).proposal.chunks[0]?.signable;
      if (!chunk || !isClassicChunk(chunk)) throw new Error("not a classic transaction");
      return chunk;
    };
    const original = await only(id);
    const revocation = await only(rev.id);
    const next = BigInt((await createHorizon(network).loadAccount(classic)).sequenceNumber()) + 1n;
    const tx = TransactionBuilder.fromXDR(revocation.txXdr, network.passphrase) as Transaction;
    const op = tx.operations[0];
    if (BigInt(original.sequence) !== next || BigInt(tx.sequence) !== next) {
      throw new Error(
        `the account's next number is ${next}, the proposal uses ${original.sequence}, the revocation ${tx.sequence}`,
      );
    }
    if (
      tx.source !== classic ||
      tx.operations.length !== 1 ||
      op?.type !== "bumpSequence" ||
      op.bumpTo !== "0"
    )
      throw new Error(`the revocation does more than consume the number: ${op?.type}`);
    return `revocation ${rev.id.slice(0, 12)} of proposal ${id.slice(0, 12)} posted, status ${rev.status}; both use sequence number ${next}, the account's next`;
  },
);

// ------------------------------------------------------------------ notifications

const received: { path: string; body: string }[] = [];
const receiver: Server = createServer((req, res) => {
  const body: Buffer[] = [];
  req.on("data", (d: Buffer) => body.push(d));
  req.on("end", () => {
    received.push({ path: req.url ?? "", body: Buffer.concat(body).toString() });
    res.writeHead(204).end();
  });
});
await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
const hookUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/hook-${Keypair.random().publicKey().slice(-8)}`;

await step(
  "webhooks: add (URL from a file), list (never shows the URL), deliver, remove by id",
  async () => {
    const urlFile = scratch.path("hook.url");
    writeFileSync(urlFile, hookUrl, { mode: 0o600 });
    const ann = as("ann");
    const added = await carriedOk(
      [
        "webhook",
        "add",
        smart,
        ...where,
        "--format",
        "json",
        "--url-file",
        urlFile,
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const hookId = (added.webhook?.id ?? added.id) as string;
    if (!hookId) throw new Error("no webhook id");
    const list = await carried(["webhook", "list", smart, ...where]);
    if (list.code !== 0 || !list.stdout.includes(hookId))
      throw new Error(`the list does not show the webhook (exit ${list.code}): ${list.stderr}`);
    if (list.stdout.includes(hookUrl) || list.stdout.includes(new URL(hookUrl).pathname))
      throw new Error("the list shows the URL");
    const before = received.length;
    const ben = as("ben");
    await carriedOk(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        smart,
        "--rule",
        String(payoutRule),
        "--payee",
        `${payeeA.publicKey()}:1`,
        "--label",
        "triggers a delivery",
        ...ben.args,
        "--yes",
      ],
      { stdin: ben.stdin },
    );
    for (let i = 0; i < 20 && received.length === before; i++)
      await new Promise((r) => setTimeout(r, 500));
    if (received.length === before) throw new Error("nothing was delivered");
    const delivery = received.at(-1);
    if (delivery?.path !== new URL(hookUrl).pathname)
      throw new Error("the delivery went to another path than the one in the file");
    const body = delivery.body;
    if (/triggers a delivery/.test(body)) throw new Error("the delivery names the label");
    const rm = as("cai");
    await carriedOk(["webhook", "remove", smart, hookId, ...where, ...rm.args, "--yes"], {
      stdin: rm.stdin,
    });
    const after = await carriedOk(["webhook", "list", smart, ...where]);
    if ((after.items as unknown[]).length !== 0) throw new Error("the webhook is still listed");
    return `delivered ${received.length - before} request, no label in it; removed by id with a signature from another signer`;
  },
);
receiver.close();

await step(
  "`carried watch --once` prints the treasury's events from the pool's events route",
  async () => {
    const r = await carried(["watch", smart, ...where, "--once", "--count", "50"]);
    if (r.code !== 0) throw new Error(r.stderr);
    for (const need of [
      "proposal.created",
      "approval.added",
      "proposal.ready",
      "proposal.executed",
    ])
      if (!r.stdout.includes(need)) throw new Error(`no ${need} in the output`);
    if (!r.stdout.includes(`Proposal ${smartId.slice(0, 8)}`))
      throw new Error("the events do not name this run's smart payout");
    return `${r.stdout.trim().split("\n").length} events printed`;
  },
);

// ------------------------------------------------------------------ what the signer sees

const typedTail = (a: string): string => a.slice(-8);
await step(
  "a first-time payee is approved on a terminal only by typing the end of its address, and the screen shows the whole address",
  async () => {
    requireTerminal();
    const fresh = await funded();
    const payee = fresh.publicKey();
    const ann = as("ann");
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payee",
        `${payee}:1`,
        "--label",
        "typed tail",
        "--after-open",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const id = made.id as string;
    const base = ["approve", id, ...where, "--key", "ben", "--keys-dir", keys];
    const asked = (extra: string): { expect: RegExp; send: string }[] => [
      { expect: /Passphrase for key/, send: PASS },
      { expect: /\[y\/N\]/, send: "y" },
      { expect: /Type its last 8 characters/, send: extra },
    ];
    const approvers = async (): Promise<number> =>
      (await carriedOk(["inspect", id, ...where])).approvers as number;
    const wrong = await carriedTyped(base, asked("WRONG123"));
    if (wrong.code === 0) throw new Error("a wrong ending was accepted");
    if (!wrong.screen.includes(payee)) throw new Error("the whole payee address was not on screen");
    if (!/Type its last 8 characters/.test(wrong.screen))
      throw new Error(`the ending was never asked for:\n${wrong.screen.slice(-600)}`);
    if (await approvers()) throw new Error("an approval was posted after a wrong ending");
    const right = await carriedTyped(base, asked(typedTail(payee)));
    if (right.code !== 0)
      throw new Error(`the right ending did not go through:\n${right.screen.slice(-600)}`);
    if ((await approvers()) !== 1) throw new Error("the approval was not posted");
    return `the full address ${payee.slice(0, 8)}...${typedTail(payee)} was on screen; a wrong ending posted nothing, the right one posted the approval`;
  },
);

let warned: { readonly file: string; readonly id: string; readonly out: string } | undefined;
await step(
  "--yes is refused when the decode carries a warning, and nothing is signed or written",
  async () => {
    const proposal = createClassicProposal({
      account: classic,
      creator: (signers.ann as Keypair).publicKey(),
      accountSequence: "100",
      groups: [
        [
          Operation.payment({
            // A payment to the treasury itself: the decode names it as a warning.
            destination: classic,
            asset: Asset.native(),
            amount: "1",
          }),
        ],
      ],
      networkPassphrase: network.passphrase,
      network: "testnet",
      now: Math.floor(Date.now() / 1000),
    });
    const file = scratch.path("warned.proposal.json");
    writeFileSync(
      file,
      exportBundle(
        {
          proposal,
          proof: signProposer(proposal, signers.ann as Keypair),
          version: 1,
          serverTime: Math.floor(Date.now() / 1000),
        },
        Math.floor(Date.now() / 1000),
      ),
    );
    const out = scratch.path("warned.sig.json");
    const ben = as("ben");
    const refused = await carried(
      ["sign", file, ...ben.args, "--yes", "--out", out, "--digest-bin", "/none"],
      { stdin: ben.stdin },
    );
    if (refused.code !== 2 || !/--yes is not accepted: the decode carries/.test(refused.stderr))
      throw new Error(
        `--yes was not refused (exit ${refused.code}): ${refused.stderr.slice(0, 300)}`,
      );
    if (existsSync(out)) throw new Error("a signature was written");
    warned = { file, id: proposal.id, out };
    return "--yes refused with a warning present: exit 2, the warning named, no signature file written";
  },
);

await step(
  "an independent digest check that disagrees with the program stops a signature, even with a named --expect",
  async () => {
    if (!warned) throw new Error("the claim before it did not run, so there is no proposal to use");
    const { file, id, out } = warned;
    // A checker that disagrees: the real one, with every answer after its stamp corrupted.
    if (!digestBuilt()) skipForTooling("the Rust digest checker is not built here");
    requireShell();
    const liar = scratch.path("digest-check-liar");
    writeFileSync(liar, `#!/bin/sh\n'${digestCheckBinary}' | sed '1!s/^[0-9a-f]/x/'\n`);
    chmodSync(liar, 0o755);
    const ben = as("ben");
    const bad = await carried(
      ["sign", file, ...ben.args, "--expect", id.slice(0, 12), "--out", out, "--digest-bin", liar],
      { stdin: ben.stdin },
    );
    if (bad.code === 0 || !/independent check disagrees/.test(bad.stderr))
      throw new Error(
        `a disagreeing check did not stop the signature (exit ${bad.code}): ${bad.stderr.slice(0, 300)}`,
      );
    if (existsSync(out)) throw new Error("a signature was written after a failed check");
    return `the checker's answer was corrupted: exit ${bad.code}, "independent check disagrees", no signature written`;
  },
);

await step(
  "--offline is accepted where nothing needs the network and refused in one sentence where something does, and a group name alone lists its commands",
  async () => {
    const payees = ["--payees-dir", scratch.path("offline-payees")];
    const list = await carried(["treasury", "list", "--offline", ...payees]);
    if (list.code !== 0 || /Unknown option/.test(list.stderr))
      throw new Error(`treasury list --offline failed (exit ${list.code}): ${list.stderr}`);
    const refused = await carried(["propose", "classic", "--offline"]);
    if (
      refused.code !== 2 ||
      !/propose needs the network, and --offline forbids that/.test(refused.stderr) ||
      refused.stderr.trim().split("\n").length !== 1
    )
      throw new Error(
        `propose --offline was not refused (exit ${refused.code}): ${refused.stderr}`,
      );
    const group = await carried(["key"]);
    const commands = ["key new", "key import", "key list", "key show", "key remove"];
    if (group.code !== 2 || !commands.every((c) => group.stderr.includes(c)))
      throw new Error(`a group name alone did not list its commands (exit ${group.code})`);
    return "treasury list --offline: exit 0; propose --offline: exit 2 with one sentence; `carried key`: the five key commands";
  },
);

await step(
  "`carried sep7` prints a link for a wallet that carries the proposed transaction and no callback; one signature sent from it is refused by the network, and pasted back it counts",
  async () => {
    const ann = as("ann");
    const ben = (signers.ben as Keypair).publicKey();
    // A treasury of its own: earlier claims left proposals open on the other one.
    const treasury = (await classicTreasury()).address;
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        treasury,
        "--payee",
        `${payeeA.publicKey()}:1`,
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const id = made.id as string;
    const link = await carriedOk(["sep7", id, "--signer", ben, ...where]);
    const uri = link.links[0].uri as string;
    const query = new URLSearchParams(uri.slice(uri.indexOf("?") + 1));
    const names = [...query.keys()].join(",");
    if (!uri.startsWith("web+stellar:tx?") || names !== "xdr,network_passphrase,msg,pubkey")
      throw new Error(`the link is not as expected: ${names}`);
    // What a wallet does with a link that has no callback: sign what it was given and send it.
    const signed = TransactionBuilder.fromXDR(
      query.get("xdr") as string,
      query.get("network_passphrase") as string,
    );
    const held = (await new PoolClient({ baseUrl: pool.url, chain: false }).fetch(id)).proposal;
    const proposed = held.chunks[0]?.signable;
    if (!proposed || !isClassicChunk(proposed) || toHex(signed.hash()) !== proposed.txHash)
      throw new Error("the link carries another transaction than the proposed one");
    signed.sign(signers.ben as Keypair);
    const state = async () => {
      const a = await createHorizon(network).loadAccount(treasury);
      const xlm = a.balances.find((b) => b.asset_type === "native")?.balance;
      return `${a.sequenceNumber()} ${xlm}`;
    };
    const untouched = await state();
    const answer = await createHorizon(network)
      .submitTransaction(signed)
      .then(
        () => "accepted",
        (e: unknown) =>
          JSON.stringify(
            (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response?.data
              ?.extras?.result_codes ?? String(e),
          ),
      );
    // One key meets the low threshold the transaction needs, not the payment's: either way it is
    // refused before a ledger, so no fee is taken and the sequence number stays.
    if (!/bad_auth/.test(answer)) throw new Error(`one signature was not refused: ${answer}`);
    if ((await state()) !== untouched)
      throw new Error("the refused submission changed the account");
    const before = (await carriedOk(["inspect", id, ...where])).approvers as number;
    const file = scratch.path("wallet.signed.xdr");
    writeFileSync(file, signed.toXDR());
    await carriedOk(["approve", id, "--signed-xdr", file, ...where, "--yes"]);
    const after = (await carriedOk(["inspect", id, ...where])).approvers as number;
    if (after !== before + 1)
      throw new Error(`the proposal holds ${after} approvals after the paste, ${before} before`);
    return `link of ${uri.length} characters for ${ben}; sent with one signature: ${answer}, balance and sequence unchanged; pasted back: ${after} approvals`;
  },
);

await step(
  "a payment proposed with no terminal prints the flags to add, and the same command with them posts it, for a smart and for a classic treasury; the code confirms no other amount",
  async () => {
    const ann = as("ann");
    const posted: string[] = [];
    for (const kind of ["smart", "classic"] as const) {
      const command = (amount: string, ...more: string[]): string[] => [
        "propose",
        kind,
        ...where,
        "--treasury",
        kind === "smart" ? smart : classic,
        ...(kind === "smart" ? ["--rule", String(payoutRule)] : []),
        "--payee",
        `${payeeA.publicKey()}:${amount}`,
        "--label",
        `scripted ${kind}`,
        ...ann.args,
        ...more,
      ];
      const refused = await carriedRefused(command("1"), { stdin: ann.stdin });
      const flags = /Add ((?:--fee \d+ )?--expect [0-9a-f]{12})/.exec(refused.message)?.[1];
      if (!flags) throw new Error(`no flags were printed: ${refused.message}`);
      const other = await carriedRefused(command("2", ...flags.split(" ")), { stdin: ann.stdin });
      if (!/does not match/.test(other.message))
        throw new Error(`the code confirmed another amount: ${other.message}`);
      const made = await carriedOk(command("1", ...flags.split(" ")), { stdin: ann.stdin });
      posted.push(`${kind}: ${flags} posted ${(made.id as string).slice(0, 12)}`);
    }
    return posted.join("; ");
  },
);

await step(
  "`carried execute` on a proposal that has run says nothing is left and opens no key; `carried inspect` says it ran and which approvals its transaction carried",
  async () => {
    // A key that does not exist is named: a command that opened keys would fail on it.
    const noKey = ["--key", "no-such-key", "--keys-dir", keys];
    const run = await carried(["execute", smartId, ...where, ...noKey]);
    if (run.code !== 0 || !/nothing left to run/.test(run.stdout))
      throw new Error(`exit ${run.code}: ${run.stdout}${run.stderr}`);
    const next = await carried(["execute", smartId, "--next", ...where]);
    if (next.code !== 1) throw new Error(`execute --next exited ${next.code} with nothing to run`);
    const shown = await carried(["inspect", smartId, ...where]);
    const text = shown.stdout;
    if (shown.code !== 0 || !/Executed in transaction [0-9a-f]{64}/.test(text))
      throw new Error(`it is not said to have run: ${shown.stderr || text}`);
    const unnamed = smartHashes.filter((h) => !text.includes(`Executed in transaction ${h}`));
    if (smartHashes.length === 0 || unnamed.length > 0)
      throw new Error(`not the transactions that ran it: ${unnamed.join(", ")}`);
    const carriedLines = text.match(/chunk\(s\), in the transactions? that ran/g) ?? [];
    if (carriedLines.length !== 2)
      throw new Error(`${carriedLines.length} of 2 approvals are said to be in the transaction`);
    for (const k of [signers.ben, signers.cai] as Keypair[]) {
      const line = new RegExp(`${k.publicKey()}[^\n]*in the transactions? that ran`);
      if (!line.test(text)) throw new Error(`no approval of ${k.publicKey()} in the transaction`);
    }
    const stale = /counts:|Checked against the chain now|Expires at|is free now/.exec(text)?.[0];
    if (stale) throw new Error(`the screen still says "${stale}"`);
    return `exit 0 and 1 (--next) without a key; 2 of 2 approvals found in the transaction`;
  },
  { retry: "read-only" },
);

stopPools();
scratch.remove();
finish("command line");
