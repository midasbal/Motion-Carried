import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TESTNET_CONTRACTS as C,
  createClassicProposal,
  createHorizon,
  ed25519Signer,
  exportBundle,
  loadClassicAccount,
  readSmartState,
  setupSafeTreasury,
  signProposer,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Account, Asset, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { carried, carriedOk, carriedRefused, carriedTyped } from "./carried-driver.js";
import { startPool, stopPools } from "./localpool.js";
import {
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  Skip,
  sendNative,
  server,
  setup,
  step,
  submitClassic,
  XLM,
} from "./support.js";

/**
 * The command line, end to end: the real `carried` program, as separate processes, against a pool
 * started here, on the test network. Keys live in a keystore made here with `carried key new`;
 * they reach the program on standard input and nowhere else.
 */
const repo = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "carried-live-"));
const keys = join(scratch, "keys");
const PASS = "live check passphrase";
async function onChain(hash: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    const r = await server.getTransaction(hash);
    if (r.status === "SUCCESS") return true;
    if (r.status === "FAILED") return false;
    await new Promise((res) => setTimeout(res, 1500));
  }
  return false;
}

const pool = await startPool(scratch);
const where = ["--pool", pool.url];
/** Arguments to sign as a keystore key, the passphrase on stdin. */
const as = (name: string): { args: string[]; stdin: string[] } => ({
  args: ["--key", name, "--passphrase-stdin", "--keys-dir", keys],
  stdin: [PASS],
});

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
    const file = join(keys, "ann.key");
    const mode = statSync(file).mode & 0o777;
    const dir = statSync(keys).mode & 0o777;
    if (mode !== 0o600 || dir !== 0o700)
      throw new Error(`modes ${mode.toString(8)} and ${dir.toString(8)}`);
    const text = readFileSync(file, "utf8");
    if (!/scrypt/.test(text) || !/aes-256-gcm/.test(text))
      throw new Error("the file is not an encrypted key");
    if (text.includes(signers.ann?.secret() as string))
      throw new Error("the secret is in the file in the clear");
    const list = await carriedOk(["key", "list", "--keys-dir", keys]);
    if (list.keys.length !== 4) throw new Error("the list is wrong");
    return `4 keys, file mode ${mode.toString(8)} in a directory of mode ${dir.toString(8)}, scrypt and AES-256-GCM`;
  },
);

await step(
  "a secret key on the command line is refused, and so is a wrong passphrase",
  async () => {
    const seed = Keypair.random().secret();
    const a = await carried(["key", "show", "ann", "--keys-dir", keys, "--secret", seed]);
    if (a.code !== 2 || !/on purpose/.test(a.stderr))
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

let classic = "";
await setup("a classic 2 of 3 treasury with the same three signers", async () => {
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
  classic = t.publicKey();
  return `${classic} ${explorer((await submitClassic(horizon, tx)).hash)}`;
});

// ------------------------------------------------------------------ smart payout

const independentHere = existsSync(join(repo, "contracts", "target", "release", "digest-check"));
let smartId = "";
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
    for (const h of hashes)
      if (!(await onChain(h))) throw new Error(`transaction ${h} is not successful on chain`);
    return `proposal ${smartId.slice(0, 12)}, ${made.chunkCount} chunks, ${hashes.map(explorer).join(" ")}`;
  },
);

await step(
  "`carried verify` recomputes the executed proposal from the pool's copy and shows the independent check's result",
  async () => {
    const r = await carriedOk(["verify", smartId, ...where]);
    if (!r.ok) throw new Error("verify did not pass");
    const ind = r.independent as { available: boolean; checks: unknown[]; failed: number };
    if (ind.failed !== 0) throw new Error("the independent implementation disagrees");
    // Without the Rust binary the claim's second half cannot be checked: say so, never PASS.
    if (!independentHere || !ind.available)
      throw new Skip(
        "the independent Rust check is not built here (run npm run digest:build); the recomputation itself verified",
      );
    return `verified; the independent Rust check ran ${ind.checks.length} comparisons and agrees`;
  },
  { retry: "read-only" },
);

await step(
  "a governance action is never run on --yes; the id it was told to expect must match",
  async () => {
    const a = await carriedRefused(["execute", smartId, ...where, "--key-stdin", "--yes"], {
      stdin: [payer.secret()],
    });
    if (!/--yes is not accepted/.test(a.message)) throw new Error(a.message);
    const b = await carriedRefused(
      ["execute", smartId, ...where, "--key-stdin", "--expect", "000000000000"],
      { stdin: [payer.secret()] },
    );
    if (!/does not match/.test(b.message)) throw new Error(b.message);
    const c = await carriedRefused(["approve", smartId, ...where, "--key-stdin"], {
      stdin: [signers.ann?.secret() as string],
    });
    if (!/terminal/i.test(c.message)) throw new Error(c.message);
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
    const file = join(scratch, "classic.proposal.json");
    await carriedOk(["export", id, ...where, "--out", file]);
    const sig = join(scratch, "ben.sig.json");
    // A new network namespace has no interface: if sign tried to connect, it would fail at once.
    const probe = spawnSync("unshare", ["-rn", "true"]);
    const ben = as("ben");
    const argv = ["sign", file, ...ben.args, "--yes", "--out", sig, "--json"];
    const cmd = probe.status === 0 ? "unshare" : process.execPath;
    const full =
      probe.status === 0
        ? ["-rn", process.execPath, join(repo, "packages", "cli", "dist", "main.js"), ...argv]
        : [join(repo, "packages", "cli", "dist", "main.js"), ...argv];
    const run = spawnSync(cmd, full, { input: `${ben.stdin.join("\n")}\n`, encoding: "utf8" });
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
    if (probe.status !== 0)
      throw new Skip(
        `no network namespace tool here (unshare), so signing without a network was not enforced; the rest ran: ${summary}`,
      );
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
    return `revocation ${rev.id.slice(0, 12)} of proposal ${id.slice(0, 12)} posted, status ${rev.status}`;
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
    const urlFile = join(scratch, "hook.url");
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
    const body = received.at(-1)?.body ?? "";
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

await step("`carried watch --once` prints the treasury's events from the Atom feed", async () => {
  const r = await carried(["watch", smart, ...where, "--once", "--count", "50"]);
  if (r.code !== 0) throw new Error(r.stderr);
  for (const need of ["proposal.created", "approval.added", "proposal.ready", "proposal.executed"])
    if (!r.stdout.includes(need)) throw new Error(`no ${need} in the output`);
  return `${r.stdout.trim().split("\n").length} events printed`;
});

// ------------------------------------------------------------------ what the signer sees

const typedTail = (a: string): string => a.slice(-8);
await step(
  "a first-time payee is approved on a terminal only by typing the end of its address, and the screen shows the whole address",
  async () => {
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
    if (await approvers()) throw new Error("an approval was posted after a wrong ending");
    const right = await carriedTyped(base, asked(typedTail(payee)));
    if (right.code !== 0)
      throw new Error(`the right ending did not go through:\n${right.screen.slice(-600)}`);
    if ((await approvers()) !== 1) throw new Error("the approval was not posted");
    return `the full address ${payee.slice(0, 8)}...${typedTail(payee)} was on screen; a wrong ending posted nothing, the right one posted the approval`;
  },
);

await step(
  "--yes is refused when the decode carries a warning, and the independent check that disagrees stops a signature",
  async () => {
    const proposal = createClassicProposal({
      account: classic,
      creator: (signers.ann as Keypair).publicKey(),
      accountSequence: "100",
      groups: [
        [
          Operation.payment({
            destination: payeeA.publicKey(),
            asset: Asset.native(),
            amount: "1",
            // An operation on behalf of another account: the decode names it as a warning.
            source: Keypair.random().publicKey(),
          }),
        ],
      ],
      networkPassphrase: network.passphrase,
      network: "testnet",
      now: Math.floor(Date.now() / 1000),
    });
    const file = join(scratch, "warned.proposal.json");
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
    const out = join(scratch, "warned.sig.json");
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
    // A checker that disagrees: the real one, with every answer after its stamp corrupted.
    const realChecker = join(repo, "contracts", "target", "release", "digest-check");
    if (!existsSync(realChecker)) throw new Skip("the Rust digest checker is not built");
    const liar = join(scratch, "digest-check-liar");
    writeFileSync(liar, `#!/bin/sh\n'${realChecker}' | sed '1!s/^[0-9a-f]/x/'\n`);
    chmodSync(liar, 0o755);
    const bad = await carried(
      [
        "sign",
        file,
        ...ben.args,
        "--expect",
        proposal.id.slice(0, 12),
        "--out",
        out,
        "--digest-bin",
        liar,
      ],
      { stdin: ben.stdin },
    );
    if (bad.code === 0 || !/independent check disagrees/.test(bad.stderr))
      throw new Error(
        `a disagreeing check did not stop the signature (exit ${bad.code}): ${bad.stderr.slice(0, 300)}`,
      );
    if (existsSync(out)) throw new Error("a signature was written after a failed check");
    return "--yes refused with a warning present (nothing written); with the independent check corrupted, a named --expect still did not reach a signature";
  },
);

stopPools();
rmSync(scratch, { recursive: true, force: true });
finish("command line");
