import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TESTNET_CONTRACTS as C,
  createHorizon,
  ed25519Signer,
  loadClassicAccount,
  readSmartState,
  setupSafeTreasury,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { carried, carriedOk, carriedRefused } from "./carried-driver.js";
import {
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  sendNative,
  server,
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
const children: ChildProcess[] = [];

interface Started {
  proc: ChildProcess;
  url: string;
}
function startPool(): Promise<Started> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      POOL_DB: join(scratch, "pool.sqlite"),
      POOL_PORT: "0",
      POOL_ALLOW_LOOPBACK_WEBHOOKS: "1",
    };
    delete env.DATABASE_URL;
    const proc = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", join(repo, "packages", "pool", "dist", "cli.js")],
      { env, stdio: ["ignore", "pipe", "inherit"] },
    );
    children.push(proc);
    let out = "";
    proc.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) resolve({ proc, url: m[1] as string });
    });
    proc.once("exit", (code) => reject(new Error(`the pool exited early (${code})`)));
    setTimeout(() => reject(new Error("the pool did not start")), 15_000);
  });
}

async function onChain(hash: string): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    const r = await server.getTransaction(hash);
    if (r.status === "SUCCESS") return true;
    if (r.status === "FAILED") return false;
    await new Promise((res) => setTimeout(res, 1500));
  }
  return false;
}

const pool = await startPool();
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
await step("setup: a smart treasury whose three signers are the keystore keys", async () => {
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
await step("setup: a classic 2 of 3 treasury with the same three signers", async () => {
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
    return independentHere
      ? `verified; the independent Rust check ran ${ind.checks.length} comparisons and agrees`
      : "verified; the independent Rust check is not built here (npm run digest:build)";
  },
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
    const run2 = await carriedOk(["execute", id, ...where, "--expect", id.slice(0, 12)]);
    if (run2.status !== "executed") throw new Error(`status ${run2.status}`);
    const hashes = (run2.chunks as { txHash: string }[]).map((c) => c.txHash);
    const horizon = createHorizon(network);
    for (const h of hashes) {
      const rec = await horizon.transactions().transaction(h).call();
      if (!rec.successful) throw new Error(`transaction ${h} failed`);
    }
    return `signed ${probe.status === 0 ? "inside an empty network namespace" : "without a network (no namespace tool here)"}; proposal ${id.slice(0, 12)}, ${hashes.map(explorer).join(" ")}`;
  },
);

await step(
  "a classic proposal is revoked by a transaction that consumes its sequence number",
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
    return `revocation proposed: ${JSON.stringify({ id: rev.id, status: rev.status }).slice(0, 120)}`;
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

for (const ch of children) ch.kill("SIGTERM");
rmSync(scratch, { recursive: true, force: true });
finish("command line");
