import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  address,
  TESTNET_CONTRACTS as C,
  createClassicProposal,
  createHorizon,
  draftOf,
  ed25519Signer,
  i128,
  loadClassicAccount,
  openProposal,
  PoolClient,
  PoolError,
  readAccessMessage,
  readSmartState,
  readTokenTarget,
  type SmartProposal,
  setupSafeTreasury,
  short,
  signEd25519,
  signerId,
  signMessage,
  signProposer,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  webhookMessage,
  webhookUrlDigest,
} from "@motion-carried/core";
import { Account, Asset, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { carried, type Json } from "./carried-driver.js";
import { assertDecodeShows, decodeEvidence, shortId, shownDecode } from "./checks.js";
import {
  children,
  type StartedPool,
  startLyingPool,
  startPool,
  stopPool,
  stopPools,
} from "./localpool.js";
import { scratchDir } from "./scratch.js";
import { submitClassic } from "./submit.js";
import {
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  onChain,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * The signature pool, end to end. A pool runs as its own process with a local store. Every party
 * (creator, approvers, executor) is a separate process that holds only the pool's address, the
 * proposal id and its own key, and talks to the pool over HTTP. Fees are paid by a throwaway
 * Friendbot-funded key held by the executor process, not by the SDF relayer proxy.
 */
const scratch = scratchDir("pool");
/** Stops the Postgres engine this script started (LIVE_POSTGRES=1), if any, and says where it listens. */
let stopDatabase: () => Promise<void> = async () => {};
let database: { url: string; connections: number } | undefined;

/** What a party prints; each command fills the fields it has. */
interface Result {
  error?: { code: string; message: string };
  id: string;
  chunkCount: number;
  status: string;
  local: string;
  ready: boolean;
  approvers: number;
  signer: string;
  lines: string[];
  /** The decode the command printed before it signed: what the party was shown. */
  shown: string[];
  recorded: string[];
  recordErrors: string[];
  bytes: number;
  chunks: { state: string; txHash: string; ledger?: number }[];
}

/**
 * Run one party as its own process: the real `carried` command, with the party's key on standard
 * input. The result keeps the fields the checks below read; a refusal comes back as `error`.
 */
async function agent(
  cmd: string,
  args: Json,
  secrets: Record<string, string> = {},
): Promise<Result> {
  const key = secrets.key;
  const stdin = key ? [key] : [];
  const keyArgs = key ? ["--key-stdin"] : [];
  const where = ["--pool", args.pool as string];
  let argv: string[];
  if (cmd === "propose") {
    const smartKind = args.kind === "smart";
    // Smart amounts arrive in stroops, classic ones in whole units; the command takes whole units.
    const whole = (x: string): string => (smartKind ? (BigInt(x) / XLM).toString() : x);
    argv = [
      "propose",
      args.kind,
      ...where,
      "--treasury",
      args.treasury,
      ...(smartKind ? ["--rule", String(args.payoutRule)] : []),
      ...(args.payees as { to: string; amount: string }[]).flatMap((p) => [
        "--payee",
        `${p.to}:${whole(p.amount)}`,
      ]),
      "--label",
      args.label,
      ...keyArgs,
      "--yes",
    ];
  } else if (cmd === "approve") argv = ["approve", args.id, ...where, ...keyArgs, "--yes"];
  else if (cmd === "inspect") argv = ["inspect", args.id, ...where];
  else if (cmd === "execute")
    argv = ["execute", args.id, ...where, ...keyArgs, "--expect", (args.id as string).slice(0, 12)];
  else if (cmd === "export") argv = ["export", args.id, ...where, "--out", args.out];
  else if (cmd === "import") argv = ["import", args.file, ...where];
  else throw new Error(`unknown command ${cmd}`);
  const r = await carried([...argv, "--json"], { stdin });
  const e = r.json.error as { code: string; message: string } | undefined;
  if (e) return { error: e } as Result;
  if (r.code !== 0 && cmd !== "execute")
    throw new Error(`carried ${cmd} exited ${r.code}: ${r.stderr.trim()}`);
  const j = r.json;
  const lines = Array.isArray(j.lines) ? j.lines : [];
  return {
    id: "",
    status: "",
    chunkCount: 0,
    local: "",
    ready: false,
    approvers: 0,
    signer: "",
    shown: shownDecode(r.stderr),
    recorded: [],
    recordErrors: [],
    bytes: 0,
    chunks: [],
    ...j,
    lines,
  } as Result;
}

/** A signer posts an approval whose signature has one character changed; the pool must refuse it. */
async function forgedApproval(poolUrl: string, id: string, kp: Keypair): Promise<Result> {
  const client = new PoolClient({ baseUrl: poolUrl });
  try {
    const p = (await client.fetch(id)).proposal;
    const approvals = p.chunks.map((c) => {
      const approval = signEd25519(c.signable as SmartProposal, kp, C.ed25519Verifier);
      const flipped = `${approval.signature.startsWith("0") ? "1" : "0"}${approval.signature.slice(1)}`;
      return { scheme: "smart" as const, approval: { ...approval, signature: flipped } };
    });
    await client.postApprovals(id, {
      signer: signerId(ed25519Signer(C.ed25519Verifier, kp.rawPublicKey())),
      approvals,
    });
    return {} as Result;
  } catch (e) {
    if (e instanceof PoolError) return { error: { code: e.code, message: e.message } } as Result;
    throw e;
  }
}

const ok = (r: Result): Result => {
  if (r.error) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r;
};
const refused = (r: Result, code: string, pattern: RegExp): string => {
  if (!r.error) throw new Error("it was accepted but should have been refused");
  if (r.error.code !== code)
    throw new Error(`refused with ${r.error.code}, expected ${code}: ${r.error.message}`);
  if (!pattern.test(r.error.message))
    throw new Error(`refused, but the message is unclear: ${r.error.message}`);
  return `${r.error.code}: ${r.error.message}`;
};
/** What the pool itself holds of a proposal, read past the commands under test. */
const held = async (poolUrl: string, id: string) =>
  (await new PoolClient({ baseUrl: poolUrl, chain: false }).fetch(id)).proposal;
/** The signer id of one of this check's keys on a smart treasury. */
const smartSigner = (k: Keypair): string =>
  signerId(ed25519Signer(C.ed25519Verifier, k.rawPublicKey()));
/** Every chunk the pool holds is executed, by exactly the transactions the executor named. */
const executedAs = async (poolUrl: string, id: string, hashes: readonly string[]) => {
  const p = await held(poolUrl, id);
  const theirs = p.chunks.map((x) => x.txHash);
  if (p.status !== "executed" || hashes.length === 0 || theirs.join() !== hashes.join()) {
    throw new Error(`the pool holds ${p.status} with ${theirs.join()}, the run ${hashes.join()}`);
  }
};

// ------------------------------------------------------------------ setup

const [a, b, c] = [Keypair.random(), Keypair.random(), Keypair.random()] as [
  Keypair,
  Keypair,
  Keypair,
];
const outsider = Keypair.random();
const secret = (k: Keypair): Record<string, string> => ({ key: k.secret() });
const funder = await funded("standard");
const payer = await funded();
const payees = await Promise.all([funded(), funded(), funded()]);
const lines = (xlm: bigint[]): { to: string; amount: string }[] =>
  xlm.map((x, i) => ({ to: payees[i]?.publicKey() ?? "", amount: (x * XLM).toString() }));

let smart = "";
let payoutRule = 0;
await setup("a safe-template smart treasury with three Ed25519 signers, funded", async () => {
  const keys = [a, b, c];
  const r = await setupSafeTreasury(server, network, {
    template: {
      signers: keys.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
      tokens: [{ contract: C.nativeAsset, label: "XLM", limit: 100n * XLM }],
    },
    deployer: funder,
    approve: ed25519Approver(keys, C.ed25519Verifier, 3),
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
  const fund = await sendNative(funder, smart, 80n * XLM);
  return `${smart} payout rule ${payoutRule}, funded ${explorer(fund)}`;
});

let classic = "";
await setup(
  "a classic 2 of 3 treasury (A, B and C each weight 1, master key weight 0)",
  async () => {
    const t = await funded();
    const horizon = createHorizon(network);
    const info = await loadClassicAccount(horizon, t.publicKey());
    const tx = new TransactionBuilder(new Account(t.publicKey(), info.sequence), {
      fee: "1000",
      networkPassphrase: network.passphrase,
    })
      .addOperation(
        Operation.setOptions({ signer: { ed25519PublicKey: a.publicKey(), weight: 1 } }),
      )
      .addOperation(
        Operation.setOptions({ signer: { ed25519PublicKey: b.publicKey(), weight: 1 } }),
      )
      .addOperation(
        Operation.setOptions({ signer: { ed25519PublicKey: c.publicKey(), weight: 1 } }),
      )
      .addOperation(
        Operation.setOptions({
          masterWeight: 0,
          lowThreshold: 1,
          medThreshold: 2,
          highThreshold: 2,
        }),
      )
      .setTimeout(120)
      .build();
    tx.sign(t);
    classic = t.publicKey();
    return `${classic} ${explorer((await submitClassic(horizon, tx)).hash)}`;
  },
);

/** With POOL_URL set, the script talks to a pool that is already running (a hosted one) instead of starting its own. */
const hosted = process.env.POOL_URL?.replace(/\/+$/, "");
/**
 * With LIVE_POSTGRES=1 the local pool runs on a real Postgres engine (the Postgres compiled to
 * WebAssembly, behind a local socket) instead of a SQLite file, so the Postgres store is what the
 * events, the feed and the deliveries below run through.
 */
if (process.env.LIVE_POSTGRES === "1" && !hosted) {
  const { PGlite } = await import("@electric-sql/pglite");
  const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
  const engine = await PGlite.create();
  const server = new PGLiteSocketServer({ db: engine, port: 0, host: "127.0.0.1" });
  await server.start();
  // The embedded engine is one session: the pool holds one connection to it.
  database = {
    url: `postgres://postgres:postgres@${server.getServerConn()}/postgres`,
    connections: 1,
  };
  stopDatabase = async () => {
    await server.stop();
    await engine.close();
  };
}
let pool!: StartedPool;
const db1 = scratch.path("pool-one.sqlite");
await step(
  hosted
    ? "the hosted pool answers health on testnet"
    : "the pool starts from a database and a port, with no other setting but this check's leave to deliver webhooks to this machine",
  async () => {
    if (hosted) {
      const dummy = spawn(process.execPath, ["-e", "setInterval(()=>{},1e6)"], { stdio: "ignore" });
      children.push(dummy);
      pool = { proc: dummy, url: hosted, port: 0 };
    } else {
      pool = await startPool(scratch.dir, {
        file: db1,
        bare: true,
        ...(database ? { database } : {}),
      });
    }
    const h = await new PoolClient({ baseUrl: pool.url }).health();
    if (!h.ok || h.network !== "testnet") throw new Error("unhealthy");
    return `${pool.url}, store ${h.store}, ledger ${h.ledger}, ${h.proposals} proposals`;
  },
);

// ------------------------------------------------------------------ webhook receiver

/** A real HTTP receiver on this machine; every delivery is checked against the secret the pool returned once. */
interface Delivery {
  path: string;
  type: string;
  proposal: string;
  tx?: string;
  eventId: string;
  signatureOk: boolean;
}
const deliveries: Delivery[] = [];
const secrets = new Map<string, string>();
const receiver: Server = createServer((req, res) => {
  let body = "";
  req.on("data", (d: Buffer) => {
    body += d.toString();
  });
  req.on("end", () => {
    const path = req.url ?? "";
    const ts = String(req.headers["x-mc-timestamp"] ?? "");
    const expected = `v1=${createHmac("sha256", secrets.get(path) ?? "")
      .update(`${ts}.${body}`)
      .digest("hex")}`;
    const event = (JSON.parse(body) as { event: { type: string; proposal: string; tx?: string } })
      .event;
    deliveries.push({
      path,
      type: event.type,
      proposal: event.proposal,
      ...(event.tx ? { tx: event.tx } : {}),
      eventId: String(req.headers["x-mc-event-id"] ?? ""),
      signatureOk: req.headers["x-mc-signature"] === expected,
    });
    res.statusCode = 204;
    res.end();
  });
});
await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
const receiverUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`;

if (!hosted) {
  await step(
    "webhooks: a signer registers a json webhook for each treasury, the secret is returned once, the URL never",
    async () => {
      const out: string[] = [];
      for (const [name, treasury] of [
        ["smart", smart],
        ["classic", classic],
      ] as const) {
        const url = `${receiverUrl}/${name}`;
        const at = Math.floor(Date.now() / 1000);
        const proof = signMessage(
          webhookMessage("register", {
            network: "testnet",
            treasury,
            target: webhookUrlDigest(url),
            at,
          }),
          a,
        );
        const res = await fetch(`${pool.url}/v1/treasuries/${treasury}/webhooks`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url, format: "json", at, proof }),
        });
        const text = await res.text();
        if (res.status !== 201) throw new Error(`registration answered ${res.status}: ${text}`);
        if (text.includes(url)) throw new Error("the registration answer contains the URL");
        const { secret: once, webhook } = JSON.parse(text) as {
          secret?: string;
          webhook: { fingerprint: string };
        };
        if (!once || once.length < 16) throw new Error("the registration answer holds no secret");
        secrets.set(`/${name}`, once);
        const listed = await fetch(`${pool.url}/v1/treasuries/${treasury}/webhooks`);
        const list = await listed.text();
        if (listed.status !== 200 || !list.includes(webhook.fingerprint))
          throw new Error(`the list route answered ${listed.status} without the webhook`);
        if (list.includes(url) || list.includes(once))
          throw new Error("the list route shows a URL or a secret");
        out.push(`${name}: ${webhook.fingerprint}`);
      }
      return out.join("; ");
    },
  );
}

// ------------------------------------------------------------------ smart flow

let id = "";
await step(
  "A creates a chunked payout (3 transfers) and authenticates as its creator",
  async () => {
    const r = ok(
      await agent(
        "propose",
        {
          pool: pool.url,
          kind: "smart",
          treasury: smart,
          payoutRule,
          payees: lines([2n, 3n, 4n]),
          label: "contractor payments",
        },
        secret(a),
      ),
    );
    id = r.id;
    const p = await held(pool.url, id);
    if (r.chunkCount !== 3 || p.chunks.length !== 3 || p.creator !== a.publicKey()) {
      throw new Error(`${p.chunks.length} chunks for 3 transfers, creator ${p.creator}`);
    }
    return `proposal ${shortId(id)}, ${r.chunkCount} chunks, creator ${p.creator.slice(0, 6)}..., status ${r.status}`;
  },
);

await step("a non-signer cannot post a proposal", async () => {
  const r = await agent(
    "propose",
    {
      pool: pool.url,
      kind: "smart",
      treasury: smart,
      payoutRule,
      payees: lines([9n, 9n, 9n]),
      label: "not allowed",
    },
    secret(outsider),
  );
  return refused(r, "not_a_signer", /not a current signer/);
});

await step(
  "B fetches, recomputes and shows the decode, then posts an approval session",
  async () => {
    const r = ok(await agent("approve", { pool: pool.url, id }, secret(b)));
    assertDecodeShows(
      r.shown,
      [2, 3, 4].map((amount, i) => ({ payee: payees[i]?.publicKey() ?? "", amount })),
    );
    const posted = (await held(pool.url, id)).approvals;
    if (posted.length !== 3 || posted.some((x) => x.signer !== smartSigner(b)))
      throw new Error(`the pool holds ${posted.length} approvals, not B's for 3 chunks`);
    return `status ${r.status}; B saw: ${decodeEvidence(r.shown)}`;
  },
);

if (!hosted)
  await step(
    "restart: the pool is stopped and started again on its database, and the proposal and its approval are still there",
    async () => {
      await stopPool(pool);
      pool = await startPool(scratch.dir, {
        file: db1,
        port: pool.port,
        ...(database ? { database } : {}),
      });
      const r = ok(await agent("inspect", { pool: pool.url, id }));
      if (r.approvers !== 1) throw new Error(`expected 1 approver, found ${r.approvers}`);
      return `proposal ${shortId(id)} still there with ${r.approvers} approval, status ${r.status}`;
    },
  );

await step("a forged approval is refused at input", async () => {
  const before = (await held(pool.url, id)).approvals.length;
  const r = await forgedApproval(pool.url, id, c);
  const why = refused(r, "invalid_approval", /does not verify/);
  const after = (await held(pool.url, id)).approvals.length;
  if (after !== before) throw new Error(`the pool held ${before} approvals, now ${after}`);
  return `${why}; still ${after} approvals`;
});

await step("C posts a genuine approval and the proposal becomes ready", async () => {
  const r = ok(await agent("approve", { pool: pool.url, id }, secret(c)));
  if (r.status !== "ready") throw new Error(`status ${r.status}`);
  return `status ${r.status}`;
});

// Tamper tests: a pool that lies, between the signer process and the real pool.
let swapWith = "";
const liar = await startLyingPool(pool.url, {
  amount: (answer) => {
    answer.proposal.chunks[0].signable.call.args[2] = i128(999n * XLM).toXDR("base64");
  },
  recipient: (answer) => {
    answer.proposal.chunks[0].signable.call.args[1] = address(outsider.publicKey()).toXDR("base64");
  },
  digest: (answer) => {
    answer.proposal.chunks[0].signable.digest = "11".repeat(32);
  },
  swap: (answer) => {
    answer.proposal = JSON.parse(swapWith);
  },
});

const tamper = (lie: string, pattern: RegExp, what: string) =>
  step(
    `a pool that serves ${what} is refused when a signer inspects the proposal`,
    () =>
      liar.lying(lie, async () =>
        refused(await agent("inspect", { pool: liar.url, id }), "tampered", pattern),
      ),
    // A read through the proxy: nothing is sent, so a dropped request may be asked again.
    { retry: "read-only" },
  );
await tamper("amount", /stated call differs|does not verify/, "a changed amount");
await tamper("recipient", /stated call differs|does not verify/, "a changed recipient");
await tamper("digest", /digest does not match/, "a changed digest");
await step(
  "a pool that serves a different proposal in place of the one asked for is refused when a signer inspects it",
  async () => {
    const other = ok(
      await agent(
        "propose",
        {
          pool: pool.url,
          kind: "smart",
          treasury: smart,
          payoutRule,
          payees: lines([7n, 7n, 7n]),
          label: "another",
        },
        secret(a),
      ),
    );
    const real = await fetch(`${pool.url}/v1/proposals/${other.id}`);
    swapWith = JSON.stringify(((await real.json()) as { proposal: unknown }).proposal);
    return liar.lying("swap", async () =>
      refused(
        await agent("inspect", { pool: liar.url, id }),
        "tampered",
        /different proposal than the one asked for/,
      ),
    );
  },
);
await step(
  "through an honest path the same proposal is read fine (the proxy changes nothing when off)",
  async () => {
    const r = ok(await agent("inspect", { pool: liar.url, id }));
    if (r.status !== "ready" || !r.ready) throw new Error(`status ${r.status}, ready ${r.ready}`);
    const served = async (base: string) =>
      JSON.stringify(
        ((await (await fetch(`${base}/v1/proposals/${id}`)).json()) as { proposal: unknown })
          .proposal,
      );
    if ((await served(liar.url)) !== (await served(pool.url)))
      throw new Error("the proxy changes the proposal with no lie on");
    return `status ${r.status}, ready ${r.ready}; the proposal served through the proxy is the pool's own`;
  },
);

await step(
  "the executor fetches the ready proposal and runs it chunk by chunk; the pool confirms on chain",
  async () => {
    const r = ok(await agent("execute", { pool: pool.url, id }, { key: payer.secret() }));
    if (r.status !== "executed")
      throw new Error(`pool status ${r.status} (local ${r.local}); ${JSON.stringify(r.recorded)}`);
    const hashes = (r.chunks as { state: string; txHash: string }[]).map((x) => {
      if (x.state !== "executed") throw new Error("a chunk is not executed");
      return x.txHash;
    });
    for (const h of hashes)
      if (!(await onChain(h))) throw new Error(`transaction ${h} is not successful on chain`);
    await executedAs(pool.url, id, hashes);
    return `status ${r.status}; ${r.recorded.length} records; ${hashes.map(explorer).join(" ")}`;
  },
);

// ------------------------------------------------------------------ classic flow

await step(
  "classic 2 of 3: A creates, B and C approve, an executor runs the chunks, the pool confirms",
  async () => {
    const made = ok(
      await agent(
        "propose",
        {
          pool: pool.url,
          kind: "classic",
          treasury: classic,
          payees: lines([1n, 2n, 3n]).map((x) => ({
            to: x.to,
            amount: (Number(x.amount) / 1e7).toString(),
          })),
          label: "classic payments",
        },
        secret(a),
      ),
    );
    const one = ok(await agent("approve", { pool: pool.url, id: made.id }, secret(b)));
    const two = ok(await agent("approve", { pool: pool.url, id: made.id }, secret(c)));
    if (two.status !== "ready")
      throw new Error(`status ${two.status} after two approvals (first gave ${one.status})`);
    const r = ok(await agent("execute", { pool: pool.url, id: made.id }, { key: payer.secret() }));
    if (r.status !== "executed")
      throw new Error(`pool status ${r.status} (local ${r.local}); ${JSON.stringify(r.recorded)}`);
    const hashes = (r.chunks as { txHash: string }[]).map((x) => x.txHash);
    for (const h of hashes) {
      const rec = await createHorizon(network).transactions().transaction(h).call();
      if (!rec.successful) throw new Error(`transaction ${h} failed`);
    }
    await executedAs(pool.url, made.id, hashes);
    return `${made.chunkCount} chunks, status ${r.status}; ${hashes.map(explorer).join(" ")}`;
  },
);

await step("a classic non-signer cannot post a proposal either", async () => {
  const r = await agent(
    "propose",
    {
      pool: pool.url,
      kind: "classic",
      treasury: classic,
      payees: [{ to: payees[0]?.publicKey() ?? "", amount: "1" }],
      label: "nope",
    },
    secret(outsider),
  );
  return refused(r, "not_a_signer", /not a current signer/);
});

// ------------------------------------------------------------------ export and import

let second!: StartedPool;
await step(
  "export a collecting proposal, import it into a second empty pool, finish and execute there",
  async () => {
    const made = ok(
      await agent(
        "propose",
        {
          pool: pool.url,
          kind: "smart",
          treasury: smart,
          payoutRule,
          payees: lines([1n, 1n, 2n]),
          label: "moved between pools",
        },
        secret(a),
      ),
    );
    const one = ok(await agent("approve", { pool: pool.url, id: made.id }, secret(b)));
    if (one.status !== "collecting") throw new Error(`status ${one.status} before the export`);
    const file = scratch.path("proposal.mcproposal.json");
    const ex = ok(await agent("export", { pool: pool.url, id: made.id, out: file }));
    second = await startPool(scratch.dir, { file: scratch.path("pool-two.sqlite") });
    const empty = await new PoolClient({ baseUrl: second.url }).health();
    if (empty.proposals !== 0) throw new Error("the second pool is not empty");
    const imp = ok(await agent("import", { pool: second.url, file }));
    if (imp.approvers !== 1)
      throw new Error(`expected 1 approver after import, found ${imp.approvers}`);
    const fin = ok(await agent("approve", { pool: second.url, id: made.id }, secret(c)));
    if (fin.status !== "ready") throw new Error(`status ${fin.status}`);
    const r = ok(
      await agent("execute", { pool: second.url, id: made.id }, { key: payer.secret() }),
    );
    if (r.status !== "executed") throw new Error(`pool status ${r.status} (local ${r.local})`);
    const hashes = (r.chunks as { txHash: string }[]).map((x) => x.txHash);
    for (const h of hashes)
      if (!(await onChain(h))) throw new Error(`transaction ${h} is not successful on chain`);
    await executedAs(second.url, made.id, hashes);
    return `file ${ex.bytes} bytes; imported with ${imp.approvers} approver; finished on pool two; ${hashes.map(explorer).join(" ")}`;
  },
);

// ------------------------------------------------------------------ webhook deliveries

if (!hosted) {
  await step(
    "webhooks: the receiver got the events of the real smart payout and the real classic payout, each signed",
    async () => {
      const has = (path: string, type: string): boolean =>
        deliveries.some((d) => d.path === path && d.type === type);
      for (let i = 0; i < 40; i++) {
        if (has("/smart", "proposal.executed") && has("/classic", "proposal.executed")) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      const mine = deliveries.filter((d) => d.path === "/classic" || d.proposal === id);
      const bad = mine.filter((d) => !d.signatureOk);
      if (bad.length > 0) throw new Error(`${bad.length} deliveries had a wrong signature`);
      const ids = deliveries.map((d) => d.eventId);
      if (new Set(ids).size !== ids.length) throw new Error("an event was delivered twice");
      const lines: string[] = [];
      for (const path of ["/smart", "/classic"]) {
        const got = mine.filter((d) => d.path === path);
        for (const need of [
          "proposal.created",
          "approval.added",
          "proposal.ready",
          "proposal.executed",
        ]) {
          if (!got.some((d) => d.type === need))
            throw new Error(`${path}: no ${need} event arrived`);
        }
        const last = got.find((d) => d.type === "proposal.executed");
        lines.push(
          `${path.slice(1)}: ${got.map((d) => d.type).join(", ")}${last?.tx ? ` ${explorer(last.tx)}` : ""}`,
        );
      }
      return `${deliveries.length} deliveries, all signatures valid; ${lines.join(" | ")}`;
    },
  );
}

// ------------------------------------------------------------------ the feed

await step(
  "the treasury feed is an Atom feed that holds this run's events, and a repeat request with its ETag answers 304",
  async () => {
    const url = `${pool.url}/v1/treasuries/${smart}/feed.atom`;
    const res = await fetch(url);
    const body = await res.text();
    if (res.status !== 200) throw new Error(`feed status ${res.status}`);
    if (!(res.headers.get("content-type") ?? "").startsWith("application/atom+xml"))
      throw new Error(`feed content type ${res.headers.get("content-type")}`);
    if (!body.startsWith("<?xml") || !body.includes('<feed xmlns="http://www.w3.org/2005/Atom"'))
      throw new Error("not an Atom feed");
    const entries = body.split("<entry>").length - 1;
    const types = [...body.matchAll(/<category term="([^"]+)"/g)].map((m) => m[1]);
    for (const need of [
      "proposal.created",
      "approval.added",
      "proposal.ready",
      "proposal.executed",
    ])
      if (!types.includes(need)) throw new Error(`the feed has no ${need} entry`);
    if (!body.includes(`Proposal ${id.slice(0, 8)} executed`))
      throw new Error("the feed does not hold this run's executed payout");
    if (/label|payee|amount/i.test(body.replace(/<id>[^<]*<\/id>/g, "")))
      throw new Error("the feed names something it should not");
    const etag = res.headers.get("etag");
    if (!etag) throw new Error("no ETag");
    const again = await fetch(url, { headers: { "if-none-match": etag } });
    if (again.status !== 304) throw new Error(`conditional request answered ${again.status}`);
    return `${url}: ${entries} entries (${[...new Set(types)].join(", ")}), ETag ${etag}, 304 on repeat`;
  },
);
await step(
  "the events route pages with a cursor: oldest first after a position, and nothing is repeated",
  async () => {
    const url = `${pool.url}/v1/treasuries/${smart}/events`;
    const first = (await (await fetch(`${url}?after=0&limit=3`)).json()) as {
      items: { seq: number }[];
    };
    if (first.items.length !== 3) throw new Error(JSON.stringify(first));
    const seqs = first.items.map((e) => e.seq);
    if (seqs.some((n, i) => i > 0 && n <= (seqs[i - 1] as number))) throw new Error("not in order");
    const second = (await (await fetch(`${url}?after=${seqs[2]}&limit=50`)).json()) as {
      items: { seq: number }[];
    };
    if (second.items.some((e) => seqs.includes(e.seq))) throw new Error("an event came twice");
    let last = seqs[2] as number;
    for (const e of second.items) {
      if (e.seq <= last) throw new Error(`seq ${e.seq} came after ${last}`);
      last = e.seq;
    }
    if (second.items.length === 0) throw new Error("nothing after the first page");
    return `${seqs.length} events, then ${second.items.length} more after seq ${seqs[2]}, none twice`;
  },
);

await step(
  "a write without a JSON content type, or from a browser origin the pool does not list, is refused",
  async () => {
    const body = JSON.stringify({ treasury: smart });
    const plain = await fetch(`${pool.url}/v1/treasuries`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body,
    });
    const foreign = await fetch(`${pool.url}/v1/treasuries`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body,
    });
    const reasonOf = async (r: Response): Promise<string> =>
      ((await r.json()) as { error?: { message?: string } }).error?.message ?? "";
    const [plainWhy, foreignWhy] = [await reasonOf(plain), await reasonOf(foreign)];
    // Each refusal must name its own cause: a malformed body is also a 400, so the status alone proves nothing.
    if (plain.status !== 400 || !/as application\/json/.test(plainWhy))
      throw new Error(`text/plain: HTTP ${plain.status} "${plainWhy}"`);
    if (foreign.status !== 400 || !/this pool's own web app only/.test(foreignWhy))
      throw new Error(`foreign origin: HTTP ${foreign.status} "${foreignWhy}"`);
    return `text/plain: HTTP ${plain.status} "${plainWhy}"; origin https://evil.example: HTTP ${foreign.status} "${foreignWhy}"`;
  },
);

// ------------------------------------------------------------------ private reads

/** A read as a reader sees it: everything that could tell one treasury from another. */
interface Answer {
  readonly status: number;
  readonly etag: string | null;
  readonly type: string | null;
  readonly body: string;
}

const DAY = 86_400;

/** One read of the pool, with a bearer token when given. The address, whole and as the feed's title shortens it, is written out of the body so two treasuries can be compared. */
async function readRaw(path: string, treasury: string, token?: string): Promise<Answer> {
  const res = await fetch(`${pool.url}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return {
    status: res.status,
    etag: res.headers.get("etag"),
    type: res.headers.get("content-type"),
    body: (await res.text())
      .replaceAll(treasury, "<treasury>")
      .replaceAll(short(treasury), "<short>"),
  };
}

/** What a signer signs to change private reads, as the request body the pool takes. */
const lastProofAt = new Map<string, number>();

const signedBy = (
  action: "on" | "off" | "issue" | "revoke",
  treasury: string,
  target: string,
  who: Keypair,
): { at: number; proof: ReturnType<typeof signMessage> } => {
  // A proof works once and names the second it was made in: the same signer asking for the same
  // thing twice inside one second would be refused as a replay, so the second ask is dated one
  // second later (the pool accepts a proof that far from its clock).
  const key = `${action}|${treasury}|${target}|${who.publicKey()}`;
  const at = Math.max(Math.floor(Date.now() / 1000), (lastProofAt.get(key) ?? 0) + 1);
  lastProofAt.set(key, at);
  return {
    at,
    proof: signMessage(
      readAccessMessage(action, { network: "testnet", treasury, target, at }),
      who,
    ),
  };
};

const listPath = (t: string): string => `/v1/proposals?treasury=${t}`;
const readRoutes = (t: string): string[] => [
  listPath(t),
  `/v1/treasuries/${t}/events`,
  `/v1/treasuries/${t}/feed.atom`,
  `/v1/treasuries/${t}/books`,
];

/** The reads of a private treasury, with the token given (or none), against the same reads of an address the pool has never seen. */
async function likeUnknown(treasury: string, token?: string): Promise<boolean> {
  const stranger = Keypair.random().publicKey();
  for (const route of readRoutes(treasury)) {
    const mine = await readRaw(route, treasury, token);
    const theirs = await readRaw(route.replaceAll(treasury, stranger), stranger);
    if (JSON.stringify(mine) !== JSON.stringify(theirs)) {
      throw new Error(
        `${route.split("?")[0]?.replace(treasury, "<treasury>")} differs: ${JSON.stringify(mine).slice(0, 260)} against ${JSON.stringify(theirs).slice(0, 260)}`,
      );
    }
  }
  const noSuch = (path: string) => readRaw(path, treasury, token);
  const real = await noSuch(`/v1/proposals/${privateProposal}`);
  const made = await noSuch(`/v1/proposals/${"ab".repeat(32)}`);
  return JSON.stringify(real) === JSON.stringify(made);
}

const privateClient = new PoolClient({ baseUrl: pool.url, chain: false });
const readerWith = (token: string): PoolClient =>
  new PoolClient({ baseUrl: pool.url, chain: false, readTokens: () => [token] });
let privateProposal = "";
let proposalsBefore = 0;
let bearer: { token: string; id: string } = { token: "", id: "" };

await step(
  "private reads: with them on, a treasury's reads are refused without a token exactly as an address the pool never saw is answered, and its list, a proposal and its events are served with one",
  async () => {
    const before = JSON.parse((await readRaw(listPath(classic), classic)).body) as {
      items: { id: string }[];
    };
    proposalsBefore = before.items.length;
    privateProposal = before.items[0]?.id ?? "";
    if (!privateProposal) throw new Error("the classic treasury has no proposal to read");
    await privateClient.setPrivateReads(classic, true, signedBy("on", classic, "none", a));
    if (!(await likeUnknown(classic)))
      throw new Error("a read without a token differs from an unknown address");
    const junk = `mcr_${"0".repeat(16)}_${"0".repeat(64)}`;
    if (!(await likeUnknown(classic, junk)))
      throw new Error("a token the pool does not know is not treated as no token");
    const target = readTokenTarget("bearer", DAY);
    const issued = await privateClient.issueReadToken(classic, {
      kind: "bearer",
      lifetimeSeconds: DAY,
      ...signedBy("issue", classic, target, a),
    });
    bearer = { token: issued.token, id: issued.info.id };
    const reader = readerWith(bearer.token);
    const listed = await reader.list(classic);
    if (listed.items.length !== proposalsBefore)
      throw new Error(`${listed.items.length} proposals with the token, ${proposalsBefore} before`);
    const one = await reader.fetch(privateProposal);
    const events = await reader.events(classic);
    if (events.items.length === 0) throw new Error("no events with the token");
    const tokens = await reader.listReadTokens(classic);
    if (
      !tokens.items.some((t) => t.id === bearer.id) ||
      JSON.stringify(tokens).includes(bearer.token.split("_")[2] ?? "?")
    )
      throw new Error("the token list is wrong or shows a secret");
    return `${classic}: without a token the list, events, feed, books and a proposal read as an unknown address (also with a token the pool does not know); with token ${bearer.id} ${listed.items.length} proposals, proposal ${shortId(one.proposal.id)}, ${events.items.length} events`;
  },
);

await step("private reads: a revoked token is refused at once, as no token", async () => {
  await privateClient.revokeReadToken(
    classic,
    bearer.id,
    signedBy("revoke", classic, bearer.id, b),
  );
  if (!(await likeUnknown(classic, bearer.token))) throw new Error("the revoked token still reads");
  const list = await readerWith(bearer.token).list(classic);
  if (list.items.length !== 0)
    throw new Error(`${list.items.length} proposals read with a revoked token`);
  return `token ${bearer.id} revoked by B: every read answers as an unknown address`;
});

await step(
  "private reads: a feed token reads the Atom feed, as a bearer token it opens no read, and the feed without it is the empty feed",
  async () => {
    const target = readTokenTarget("feed", DAY);
    const issued = await privateClient.issueReadToken(classic, {
      kind: "feed",
      lifetimeSeconds: DAY,
      ...signedBy("issue", classic, target, a),
    });
    const feed = `/v1/treasuries/${classic}/feed.atom`;
    const withToken = await readRaw(`${feed}?token=${issued.token}`, classic);
    const entries = withToken.body.split("<entry>").length - 1;
    if (
      withToken.status !== 200 ||
      !withToken.type?.startsWith("application/atom+xml") ||
      entries === 0
    )
      throw new Error(`feed with the token: HTTP ${withToken.status}, ${entries} entries`);
    const without = await readRaw(feed, classic);
    const stranger = Keypair.random().publicKey();
    const unknown = await readRaw(`/v1/treasuries/${stranger}/feed.atom`, stranger);
    if (without.body.includes("<entry>") || JSON.stringify(without) !== JSON.stringify(unknown))
      throw new Error("the feed without a token is not the unknown address's empty feed");
    if (!(await likeUnknown(classic, issued.token)))
      throw new Error("a feed token opened a route other than the feed");
    return `${entries} entries with the feed token, ${without.body.includes("<entry>") ? "some" : "none"} without it; as a bearer token it opens nothing`;
  },
);

await step(
  "private reads: a token whose issuer was removed from the treasury stops working",
  async () => {
    const target = readTokenTarget("bearer", DAY);
    const issued = await privateClient.issueReadToken(classic, {
      kind: "bearer",
      lifetimeSeconds: DAY,
      ...signedBy("issue", classic, target, c),
    });
    const before = await readerWith(issued.token).list(classic);
    if (before.items.length !== proposalsBefore) throw new Error("the new token does not read");
    // A and B (threshold 2) remove C, the issuer, from the account.
    const horizon = createHorizon(network);
    const info = await loadClassicAccount(horizon, classic);
    const tx = new TransactionBuilder(new Account(classic, info.sequence), {
      fee: "1000",
      networkPassphrase: network.passphrase,
    })
      .addOperation(
        Operation.setOptions({ signer: { ed25519PublicKey: c.publicKey(), weight: 0 } }),
      )
      .setTimeout(120)
      .build();
    tx.sign(a);
    tx.sign(b);
    const removed = await submitClassic(horizon, tx);
    // The pool revokes only on a certain reading: two readings at least 300 seconds apart that both miss the issuer (it re-checks on a cache miss and in its sweep, every minute).
    const started = Date.now();
    const reader = readerWith(issued.token);
    for (;;) {
      if ((await reader.list(classic)).items.length === 0) break;
      if (Date.now() - started > 420_000)
        throw new Error("the token still reads seven minutes after its issuer was removed");
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (!(await likeUnknown(classic, issued.token)))
      throw new Error("the refused token is not answered as an unknown address");
    return `C removed ${explorer(removed.hash)}; token ${issued.info.id} refused ${Math.round((Date.now() - started) / 1000)} s later`;
  },
);

await step(
  "private reads: every change of read access is an event of the treasury that names the signer and the token's id, and no event holds a token value",
  async () => {
    const target = readTokenTarget("bearer", DAY);
    const issued = await privateClient.issueReadToken(classic, {
      kind: "bearer",
      lifetimeSeconds: DAY,
      ...signedBy("issue", classic, target, a),
    });
    const reader = readerWith(issued.token);
    const events = (await reader.events(classic, { after: 0, limit: 100 })).items;
    const changes = events.filter((e) => e.type === "access.changed");
    const signerOf = (k: Keypair): string => short(k.publicKey());
    // The sweep's revocation of the removed signer's token is not a signer's act and writes none.
    const wanted = [
      ["on", a],
      ["issue", a],
      ["revoke", b],
      ["issue", a],
      ["issue", c],
      ["issue", a],
    ] as const;
    const seen = changes.map((e) => `${e.access?.action} by ${e.access?.by}`);
    if (seen.join(", ") !== wanted.map(([x, k]) => `${x} by ${signerOf(k)}`).join(", "))
      throw new Error(`access events: ${seen.join(", ")}`);
    const unnamed = changes.filter(
      (e) => /^(issue|revoke)$/.test(e.access?.action ?? "") && !e.access?.token?.id,
    );
    if (unnamed.length > 0) throw new Error(`${unnamed.length} token changes name no token`);
    const named = new Set(changes.flatMap((e) => (e.access?.token ? [e.access.token.id] : [])));
    const kept = new Set((await reader.listReadTokens(classic)).items.map((t) => t.id));
    if (named.size !== kept.size || ![...named].every((id) => kept.has(id)))
      throw new Error("the tokens the events name are not the tokens the pool keeps");
    if (!changes.some((e) => e.access?.action === "revoke" && e.access.token?.id === bearer.id))
      throw new Error("the revocation does not name its token");
    const text = JSON.stringify(changes);
    if (/mc[rf]_/.test(text) || /[0-9a-f]{64}/.test(text))
      throw new Error("an event holds something that looks like a token value");
    return `${changes.length} access events for ${classic}, named by short signer id and token id (${named.size} tokens), none with a token value`;
  },
);

await step(
  "a stranger's registration is answered the same, with no book status, whether the book is new or already kept and whether the treasury is private or public",
  async () => {
    const register = async (treasury: string) => {
      const res = await fetch(`${pool.url}/v1/treasuries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ treasury }),
      });
      return {
        status: res.status,
        etag: res.headers.get("etag"),
        body: (await res.text()).replaceAll(treasury, "<treasury>"),
      };
    };
    const open = payer.publicKey();
    const first = await register(open);
    const privateFirst = await register(classic);
    const [closed, public1] = [await register(classic), await register(open)];
    if (JSON.stringify(closed) !== JSON.stringify(public1))
      throw new Error(`${JSON.stringify(closed)} against ${JSON.stringify(public1)}`);
    for (const other of [first, privateFirst])
      if (JSON.stringify(other) !== JSON.stringify(public1))
        throw new Error(`${JSON.stringify(other)} against kept ${JSON.stringify(public1)}`);
    if (closed.status !== 200 || /fromLedger|movements|atCreation/.test(closed.body))
      throw new Error(`HTTP ${closed.status} ${closed.body}`);
    return `HTTP ${closed.status} ${closed.body} for a first registration, a kept book of a private treasury and one of a public treasury alike`;
  },
);

await step(
  "a private treasury's proposal posted again without a read token is refused and its view is not given; with the treasury's read token the same post answers with the view",
  async () => {
    // Reads of the treasury are private from the claims above; make sure.
    const target = readTokenTarget("bearer", DAY);
    const horizon = createHorizon(network);
    const q = openProposal(
      createClassicProposal({
        account: classic,
        creator: a.publicKey(),
        accountSequence: (await loadClassicAccount(horizon, classic)).sequence,
        groups: [
          [
            Operation.payment({
              destination: payer.publicKey(),
              asset: Asset.native(),
              amount: "1",
            }),
          ],
        ],
        networkPassphrase: network.passphrase,
        network: "testnet",
        now: Math.floor(Date.now() / 1000),
        label: "posted twice",
      }),
      Math.floor(Date.now() / 1000),
    );
    const proof = signProposer(q, a);
    const issued = await privateClient.issueReadToken(classic, {
      kind: "bearer",
      lifetimeSeconds: DAY,
      ...signedBy("issue", classic, target, a),
    });
    const reader = new PoolClient({
      baseUrl: pool.url,
      chain: false,
      readTokens: () => [issued.token],
    });
    const first = await reader.create(draftOf(q), proof);
    const stranger = new PoolClient({ baseUrl: pool.url, chain: false });
    let said = "";
    try {
      await stranger.create(draftOf(q), proof);
    } catch (e) {
      if (!(e instanceof PoolError)) throw e;
      said = `${e.code}: ${e.message}`;
    }
    if (!said) throw new Error("the second post without a token was answered with the proposal");
    if (/posted twice|"chunks"/.test(said))
      throw new Error(`the refusal shows the proposal: ${said}`);
    const again = await reader.create(draftOf(q), proof).then(
      (v) => v.proposal.id,
      (e: unknown) => `refused: ${e instanceof Error ? e.message : String(e)}`,
    );
    if (again !== first.proposal.id)
      throw new Error(`with the token the post gave ${again}, not ${first.proposal.id}`);
    return `without a token: ${said.slice(0, 200)}; with token ${issued.info.id} the same post answered with proposal ${shortId(again)}`;
  },
);

await step(
  "a monitor that probes the pool with HEAD on its health route gets the same status and headers as GET and no body, and HEAD on any other route is still refused",
  async () => {
    const get = await fetch(`${pool.url}/v1/health`);
    const head = await fetch(`${pool.url}/v1/health`, { method: "HEAD" });
    const body = await head.text();
    if (head.status !== get.status || head.status !== 200)
      throw new Error(`HEAD answered ${head.status}, GET ${get.status}`);
    if (body !== "") throw new Error(`HEAD carried a body of ${body.length} characters`);
    if (head.headers.get("content-type") !== get.headers.get("content-type"))
      throw new Error("HEAD and GET differ in content type");
    const other = await fetch(`${pool.url}/v1/proposals`, { method: "HEAD" });
    if (other.status === 200) throw new Error("HEAD on another route answered 200");
    return `HEAD ${head.status} with no body, content type ${head.headers.get("content-type")}; HEAD /v1/proposals answered ${other.status}`;
  },
);

receiver.close();

// ------------------------------------------------------------------ done

liar.close();
stopPools();
await stopDatabase();
scratch.remove();
finish("pool");
