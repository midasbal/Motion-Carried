import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  addApprovalSession,
  address,
  applyRevalidation,
  TESTNET_CONTRACTS as C,
  createHorizon,
  createSmartPayout,
  deployContract,
  ed25519Signer,
  executeSmartProposal,
  gatherFacts,
  i128,
  inspectProposal,
  invokeAsSource,
  loadClassicAccount,
  MAINNET,
  openProposal,
  PoolClient,
  parsePayeeArgs,
  proposalPayments,
  readContract,
  readSmartState,
  readTokenUnits,
  revalidateProposal,
  type SmartProposal,
  setupSafeTreasury,
  short,
  signEd25519,
  signerId,
  smartPayoutOf,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  tokensNamed,
  uploadWasm,
} from "@motion-carried/core";
import {
  Account,
  Asset,
  Keypair,
  Memo,
  nativeToScVal,
  Operation,
  StrKey,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { carried, carriedOk, carriedTyped, keystoreAs, LIVE_PASSPHRASE } from "./carried-driver.js";
import { startPool, stopPools } from "./localpool.js";
import { cliMain, repoPath } from "./repo.js";
import { scratchDir } from "./scratch.js";
import { submitClassic } from "./submit.js";
import {
  ed25519Approver,
  explorer,
  finish,
  funded,
  nativeBalance,
  network,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";
import { namespaceMissing, requireTerminal, skipForTooling } from "./tooling.js";

/**
 * Payout composer and preflight, end to end through the real `carried` program: one payee list with
 * deliberately broken lines, refused line by line from what the chain says, then fixed and executed
 * on a classic and a smart treasury.
 */
const scratch = scratchDir("payouts");
const keys = scratch.path("keys");
const payeesDir = scratch.path("payees");
const PASS = LIVE_PASSPHRASE;
const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const book = ["--payees-dir", payeesDir];
const as = keystoreAs(keys);
const horizon = createHorizon(network);
const client = new PoolClient({ baseUrl: pool.url, chain: false });

/** How many proposals the pool holds for a treasury, whatever their status. */
const inPool = async (treasury: string): Promise<number> =>
  (await client.listAll(treasury)).items.length;

const signers: Record<string, Keypair> = {
  ann: Keypair.random(),
  ben: Keypair.random(),
  cai: Keypair.random(),
};
for (const [name, kp] of Object.entries(signers)) {
  await carriedOk(
    ["key", "import", name, "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
    {
      stdin: [kp.secret(), PASS],
    },
  );
}

/** Sign and submit a classic transaction built from operations. */
async function classicTx(
  from: Keypair,
  ops: ReturnType<typeof Operation.payment>[],
  extra: Keypair[] = [],
) {
  const info = await loadClassicAccount(horizon, from.publicKey());
  const b = new TransactionBuilder(new Account(from.publicKey(), info.sequence), {
    fee: String(1000 * ops.length),
    networkPassphrase: network.passphrase,
  });
  for (const o of ops) b.addOperation(o);
  const tx = b.setTimeout(120).build();
  tx.sign(from, ...extra);
  return (await submitClassic(horizon, tx)).hash;
}

// ------------------------------------------------------------------ the world

const issuer = await funded("small");
const USD = new Asset("USD", issuer.publicKey());
const treasuryKey = await funded("small");
const authed = await funded("small");
const frozen = await funded("small");
const noTrust = await funded("small");
const memoReq = await funded("small");
const missing = Keypair.random();

let classic = "";
let adoptedId = "";
await setup(
  "an issuer that must approve every holder, five payees in five states, and a classic 2 of 3 treasury holding the asset",
  async () => {
    const hashes: string[] = [];
    hashes.push(await classicTx(issuer, [Operation.setOptions({ setFlags: 1 | 2 }) as never]));
    for (const k of [treasuryKey, authed, frozen, memoReq]) {
      hashes.push(await classicTx(k, [Operation.changeTrust({ asset: USD }) as never]));
    }
    hashes.push(
      await classicTx(issuer, [
        ...[treasuryKey, authed, frozen, memoReq].map(
          (k) =>
            Operation.setTrustLineFlags({
              trustor: k.publicKey(),
              asset: USD,
              flags: { authorized: true },
            }) as never,
        ),
        Operation.payment({
          destination: treasuryKey.publicKey(),
          asset: USD,
          amount: "500",
        }) as never,
      ]),
    );
    hashes.push(
      await classicTx(issuer, [
        Operation.setTrustLineFlags({
          trustor: frozen.publicKey(),
          asset: USD,
          flags: { authorized: false },
        }) as never,
      ]),
    );
    hashes.push(
      await classicTx(memoReq, [
        Operation.manageData({ name: "config.memo_required", value: "1" }) as never,
      ]),
    );
    hashes.push(
      await classicTx(treasuryKey, [
        ...Object.values(signers).map(
          (k) =>
            Operation.setOptions({
              signer: { ed25519PublicKey: k.publicKey(), weight: 1 },
            }) as never,
        ),
        Operation.setOptions({
          masterWeight: 0,
          lowThreshold: 1,
          medThreshold: 2,
          highThreshold: 2,
        }) as never,
      ]),
    );
    classic = treasuryKey.publicKey();
    return `treasury ${classic}; last setup ${explorer(hashes[hashes.length - 1] as string)}`;
  },
);

const csvOf = (rows: string[]): string => {
  const file = scratch.path(`list-${Math.random().toString(36).slice(2, 8)}.csv`);
  writeFileSync(file, `address,amount,asset,memo\n${rows.join("\n")}\n`);
  return file;
};
const asset = `USD:${issuer.publicKey()}`;
const broken = csvOf([
  `${authed.publicKey()},5,${asset},`, // fine
  `${missing.publicKey()},5,${asset},`, // account does not exist
  `${noTrust.publicKey()},5,${asset},`, // no trustline
  `${frozen.publicKey()},5,${asset},`, // trustline frozen by the issuer
  `${memoReq.publicKey()},5,${asset},`, // memo required, none given
  `${issuer.publicKey()},5,${asset},`, // the issuer itself
]);

await step(
  "a payee list with broken lines is refused line by line, from what the chain says, and nothing is created",
  async () => {
    const before = (await loadClassicAccount(horizon, classic)).sequence;
    const r = await carried([
      "preflight",
      "classic",
      ...where,
      "--treasury",
      classic,
      "--payees-file",
      broken,
      ...book,
      "--json",
    ]);
    if (r.code !== 1) throw new Error(`exit ${r.code}: ${r.stderr}`);
    const lines = r.json.lines as {
      line: number;
      findings: { code: string; severity: string }[];
    }[];
    for (const l of lines) {
      const want = l.line === 7 ? "warning" : "fail";
      if (l.findings.some((f) => f.severity !== want))
        throw new Error(`line ${l.line} is not judged ${want}: ${JSON.stringify(l.findings)}`);
    }
    const codes = lines.map((l) => [l.line, l.findings.map((f) => f.code).join("+")]);
    const want: [number, string][] = [
      [2, ""],
      [3, "no-account"],
      [4, "no-trustline"],
      [5, "not-authorized"],
      [6, "memo-required"],
      [7, "to-issuer"],
    ];
    for (const [line, code] of want) {
      const got = codes.find((c) => c[0] === line)?.[1];
      if (got !== code) throw new Error(`line ${line}: expected "${code}", saw "${got}"`);
    }
    const text = await carried([
      "preflight",
      "classic",
      ...where,
      "--treasury",
      classic,
      "--payees-file",
      broken,
      ...book,
    ]);
    const made = await carried(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payees-file",
        broken,
        ...book,
        ...as("ann").args,
        "--yes",
      ],
      { stdin: as("ann").stdin },
    );
    if (made.code === 0 || !/blocked lines?: nothing was created\./.test(made.stderr))
      throw new Error(`the broken list was not refused for its lines: ${made.stderr.slice(-300)}`);
    if ((await inPool(classic)) !== 0) throw new Error("the pool holds a proposal for the list");
    if ((await loadClassicAccount(horizon, classic)).sequence !== before)
      throw new Error("the treasury's sequence moved");
    if (!/Treasury: |BLOCKED/.test(text.stdout + text.stderr))
      throw new Error("no readable verdicts");
    return `lines 3 to 6 blocked (no account, no trustline, frozen, memo required), line 7 a warning (the issuer); propose exited ${made.code} and posted nothing. ${`${text.stdout}\n${text.stderr}`
      .split("\n")
      .filter((l) => /BLOCKED|NOTE/.test(l))
      .slice(0, 3)
      .join(" | ")}`;
  },
);

await step(
  "a list with a malformed line names the line, before the chain is asked anything",
  async () => {
    const file = csvOf([
      `${authed.publicKey()},5,${asset},`,
      `${noTrust.publicKey()},1.12345678,${asset},`,
      `GNOTANADDRESS,3,${asset},`,
    ]);
    const args = [
      "preflight",
      "classic",
      ...where,
      "--treasury",
      classic,
      "--payees-file",
      file,
      "--json",
    ];
    const named = (code: number, msg: string): boolean =>
      code === 2 && /Line 3: .*never rounded/.test(msg) && /Line 4: /.test(msg);
    const r = await carried(args);
    const msg = (r.json.error as { message: string }).message;
    if (!named(r.code, msg)) throw new Error(`${r.code} ${msg}`);
    // In a new network namespace there is no chain to ask: the same answer must come without one.
    const why = namespaceMissing();
    if (why) skipForTooling(`${why}; the lines were named, but not with the network cut off`);
    const cut = spawnSync("unshare", ["-rn", process.execPath, cliMain, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...scratch.env },
    });
    const said = (JSON.parse(cut.stdout || "{}").error as { message: string } | undefined)?.message;
    if (!named(cut.status ?? -1, said ?? ""))
      throw new Error(`with no network: ${cut.status} ${said ?? cut.stderr}`);
    return `the same with no network: ${msg.replace(/\n/g, " | ")}`;
  },
);

// ------------------------------------------------------------------ fix and execute (classic)

let classicId = "";
await step(
  "fixed and run on a classic treasury: trustline added, authorization restored, memo given, issuer line dropped",
  async () => {
    const noTrustHash = await classicTx(noTrust, [Operation.changeTrust({ asset: USD }) as never]);
    await classicTx(issuer, [
      Operation.setTrustLineFlags({
        trustor: noTrust.publicKey(),
        asset: USD,
        flags: { authorized: true },
      }) as never,
      Operation.setTrustLineFlags({
        trustor: frozen.publicKey(),
        asset: USD,
        flags: { authorized: true },
      }) as never,
    ]);
    const fixed = csvOf([
      `${authed.publicKey()},5,${asset},`,
      `${noTrust.publicKey()},5,${asset},`,
      `${frozen.publicKey()},5,${asset},`,
      `${memoReq.publicKey()},5,${asset},invoice 17`,
      `${missing.publicKey()},2,,`,
    ]);
    // The new account line is XLM: without --create-accounts it is refused, with it the payout creates the account.
    const refused = await carried([
      "preflight",
      "classic",
      ...where,
      "--treasury",
      classic,
      "--payees-file",
      fixed,
      ...book,
      "--json",
    ]);
    const held = (refused.json.lines as { findings: { code: string }[] }[] | undefined)?.[4];
    if (refused.code !== 1 || !held?.findings.some((f) => f.code === "no-account"))
      throw new Error(`a payment to a missing account was not blocked: ${refused.stderr}`);
    const ann = as("ann");
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payees-file",
        fixed,
        "--create-accounts",
        ...book,
        "--label",
        "payroll",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    classicId = made.id;
    for (const k of ["ben", "cai"]) {
      const a = as(k);
      await carriedOk(["approve", classicId, ...where, ...a.args, "--yes"], { stdin: a.stdin });
    }
    const run = await carriedOk(
      ["execute", classicId, ...where, "--key-stdin", "--expect", classicId.slice(0, 12)],
      { stdin: [issuer.secret()] },
    );
    if (run.status !== "executed") throw new Error(`status ${run.status}`);
    const hashes = (run.chunks as { txHash: string }[]).map((c) => c.txHash);
    const memos: unknown[] = [];
    for (const h of hashes) {
      const rec = await horizon.transactions().transaction(h).call();
      if (!rec.successful) throw new Error(`transaction ${h} failed`);
      memos.push(rec.memo);
    }
    if (!memos.includes("invoice 17")) throw new Error(`no transaction carries the memo: ${memos}`);
    await horizon.loadAccount(missing.publicKey());
    return `proposal ${classicId.slice(0, 12)}, ${made.chunkCount} chunks (grouped by memo), the missing account created; trustline ${explorer(noTrustHash)} ${hashes.map(explorer).join(" ")}`;
  },
);

// ------------------------------------------------------------------ re-run and look-alikes

await step(
  "a payout is run again from an earlier proposal: it pays exactly what the earlier one paid, and the check finds no blocked line",
  async () => {
    const ann = as("ann");
    const again = await carried(
      ["rerun", classicId, ...where, ...book, "--create-accounts", ...ann.args, "--yes"],
      { stdin: ann.stdin },
    );
    const text = again.stderr;
    if (!/Payees taken from proposal/.test(text)) throw new Error(text.slice(0, 300));
    const id = /Posted proposal ([0-9a-f]{64})/.exec(again.stdout)?.[1];
    if (!id) throw new Error(`the re-run was not posted (${again.code}): ${text.slice(0, 400)}`);
    if (!/\b5 lines: \d+ ready, 0 blocked\./.test(text))
      throw new Error(`known payees were reported as new, or no summary: ${text.slice(0, 600)}`);
    const paid = async (of: string): Promise<string> =>
      proposalPayments((await client.fetch(of)).proposal)
        .map((p) => `${p.to} ${p.units} ${JSON.stringify(p.asset)}`)
        .sort()
        .join("; ");
    if ((await paid(id)) !== (await paid(classicId)))
      throw new Error("the re-run does not pay what the earlier proposal paid");
    await carriedOk(["cancel", id, ...where, ...as("ann").args, "--yes"], {
      stdin: as("ann").stdin,
    }).catch(() => undefined);
    return `proposal ${id.slice(0, 12)} drafted from ${classicId.slice(0, 12)} and checked again; no first-time payee`;
  },
);

await step(
  "a new payee whose address starts and ends like a known payee raises a critical warning that needs the typed id (the check runs with a narrowed window of 2 first and 2 last characters; a real twin needs 40 bits of mining)",
  async () => {
    // A real look-alike needs 40 bits of mining; the window is narrowed here (and in the claim title) so one can be found in a moment.
    const head = 2;
    const tail = 2;
    let twin = Keypair.random();
    const known = authed.publicKey();
    while (
      !(
        twin.publicKey().slice(0, head) === known.slice(0, head) &&
        twin.publicKey().slice(-tail) === known.slice(-tail)
      )
    ) {
      twin = Keypair.random();
    }
    const file = csvOf([`${twin.publicKey()},1,,`]);
    const r = await carried([
      "preflight",
      "classic",
      ...where,
      "--treasury",
      classic,
      "--payees-file",
      file,
      "--lookalike",
      `${head},${tail}`,
      ...book,
      "--create-accounts",
      "--json",
    ]);
    const finding = (r.json.payees as { code: string; severity: string }[]).find(
      (p) => p.code === "lookalike",
    );
    if (finding?.severity !== "critical") throw new Error(JSON.stringify(r.json.payees));
    const ann = as("ann");
    const noId = await carried(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payees-file",
        file,
        "--lookalike",
        `${head},${tail}`,
        "--create-accounts",
        ...book,
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const why = `--yes is not accepted for this action \\([\\s\\S]*starts and ends like ${known}`;
    if (noId.code === 0 || !new RegExp(why).test(noId.stderr + noId.stdout))
      throw new Error(`--yes was not refused: ${noId.stderr.slice(0, 300)}`);
    return `critical look-alike (window ${head} first and ${tail} last characters) of ${known.slice(0, 8)}...: ${twin.publicKey().slice(0, 8)}...${twin.publicKey().slice(-6)}; --yes refused, the short id must be typed`;
  },
);

// ------------------------------------------------------------------ check, wallet-signed intake, adoption, slots

await step(
  "carried check reads the treasury and a real mainnet account and says in plain words how many signers control them and how few reach a payment",
  async () => {
    const mine = await carriedOk(["check", classic]);
    const codes = (mine.findings as { code: string }[]).map((f) => f.code);
    if (!codes.includes("one-key-can-invalidate")) throw new Error(`findings: ${codes}`);
    if (codes.includes("master-key-active") || codes.includes("single-key-controls"))
      throw new Error(`unexpected findings: ${codes}`);
    const said = await carried(["check", classic]);
    const mineWords = said.stdout;
    if (!mineWords.includes(`${short(classic)} has 3 signers with a total weight of 3.`))
      throw new Error(`the signers are not counted in words: ${mineWords}`);
    if (!/weight +0 {2}the account's own key/.test(mineWords))
      throw new Error("the account's own key is not shown as weighing nothing");
    const names = new Set(Object.values(signers).map((k) => short(k.publicKey())));
    for (const category of ["Medium", "High"]) {
      const line = new RegExp(
        `${category} threshold 2 \\([^)]*\\) is reached by as few as 2 signers: (.*)\\.`,
      ).exec(mineWords)?.[1];
      const who = [...(line ?? "").matchAll(/(G\w{5}\.\.\.\w{4}) \(weight 1\)/g)].map((m) => m[1]);
      if (who.length !== 2 || who[0] === who[1] || !who.every((w) => names.has(w as string)))
        throw new Error(`${category}: the words do not name two of the three signers: ${line}`);
    }
    // The real account: the counts in the words must be the ones worked out here from the ledger.
    const mtl = "GACKTN5DAZGWXRWB2WLM6OPBDHAMT6SJNGLJZPQMEZBUR4JUGBX2UK7V";
    const real = await loadClassicAccount(createHorizon(MAINNET), mtl);
    const weights = real.signers
      .map((s) => s.weight)
      .filter((w) => w > 0)
      .sort((a, b) => b - a);
    const total = weights.reduce((n, w) => n + w, 0);
    let fewest = 0;
    for (let sum = 0; sum < real.thresholds.medium && fewest < weights.length; fewest++)
      sum += weights[fewest] as number;
    const words = (await carried(["check", mtl, "--network", "mainnet"])).stdout;
    const counted = `${short(mtl)} has ${weights.length} signers with a total weight of ${total}.`;
    const reached = new RegExp(
      `Medium threshold ${real.thresholds.medium} \\([^)]*\\) is reached by as few as ${fewest} signers?: `,
    );
    if (weights.length < 10 || !words.includes(counted) || !reached.test(words))
      throw new Error(`the words about the mainnet account: ${words.slice(0, 900)}`);
    return `the 2 of 3 treasury: two of its three signers reach payments and changes; mainnet ${mtl.slice(0, 8)}... ${weights.length} signers, weight ${total}, payments take at least ${fewest}; nothing signed or sent`;
  },
);

const sameChunkXdr = async (id: string): Promise<string> => {
  const raw = await carriedOk(["verify", id, ...where, "--xdr"]);
  return (raw.xdr as { xdr: string }[])[0]?.xdr as string;
};

await step(
  "a transaction signed in a wallet or Lab (here a local key signs the XDR the way the wallet would) is taken in as approvals; a changed transaction, a stranger's signature and a forged one are not",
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
        `${authed.publicKey()}:1`,
        "--label",
        "wallet signed",
        ...book,
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const id = made.id as string;
    const unsigned = await sameChunkXdr(id);
    const signed = (k: Keypair): string => {
      const tx = TransactionBuilder.fromXDR(unsigned, network.passphrase) as ReturnType<
        TransactionBuilder["build"]
      >;
      tx.sign(k);
      return tx.toXDR();
    };
    const dir = mkdtempSync(scratch.path("wallet-"));
    const files = {
      ben: join(dir, "ben.xdr"),
      cai: join(dir, "cai.xdr"),
      stranger: join(dir, "stranger.xdr"),
      changed: join(dir, "changed.xdr"),
      forged: join(dir, "forged.xdr"),
    };
    writeFileSync(files.ben, signed(signers.ben as Keypair));
    writeFileSync(files.cai, signed(signers.cai as Keypair));
    writeFileSync(files.stranger, signed(Keypair.random()));
    const parsed = TransactionBuilder.fromXDR(unsigned, network.passphrase) as ReturnType<
      TransactionBuilder["build"]
    >;
    const changed = new TransactionBuilder(
      new Account(classic, (BigInt(parsed.sequence) - 1n).toString()),
      {
        fee: "100",
        networkPassphrase: network.passphrase,
        timebounds: { minTime: 0, maxTime: Number(parsed.timeBounds?.maxTime) },
      },
    )
      .addMemo(Memo.text("added by the wallet"))
      .addOperation(
        Operation.payment({ destination: authed.publicKey(), asset: Asset.native(), amount: "1" }),
      )
      .build();
    changed.sign(signers.ben as Keypair);
    writeFileSync(files.changed, changed.toXDR());
    const refused = await carried([
      "approve",
      id,
      ...where,
      "--signed-xdr",
      files.changed,
      "--json",
    ]);
    const msg = (refused.json.error as { message: string } | undefined)?.message ?? "";
    if (
      refused.code === 0 ||
      !/is not a chunk of this proposal/.test(msg) ||
      !/same account and sequence number/.test(msg)
    )
      throw new Error(`a changed transaction: ${refused.code} ${msg}`);
    // Forged: a signer's signature over another transaction, put on this one.
    const forged = TransactionBuilder.fromXDR(unsigned, network.passphrase) as ReturnType<
      TransactionBuilder["build"]
    >;
    forged.addDecoratedSignature(changed.signatures[0] as (typeof changed.signatures)[number]);
    writeFileSync(files.forged, forged.toXDR());
    for (const [whose, file, note] of [
      ["a stranger's", files.stranger, /matches no signer of the treasury/],
      ["a forged", files.forged, /does not verify against the transaction hash/],
    ] as const) {
      const none = await carried(["approve", id, ...where, "--signed-xdr", file, "--json"]);
      const said = (none.json.error as { message: string } | undefined)?.message ?? "";
      if (none.code === 0 || !/No complete approval/.test(said) || !note.test(none.stderr))
        throw new Error(`${whose} signature: ${none.code} ${said} ${none.stderr}`);
    }
    const ok = await carriedOk([
      "approve",
      id,
      ...where,
      "--signed-xdr",
      files.ben,
      "--signed-xdr",
      files.cai,
    ]);
    if (ok.status !== "ready") throw new Error(`status ${ok.status}`);
    const took = [...(ok.signers as string[])].sort().join();
    if (
      took !==
      [signers.ben, signers.cai]
        .map((k) => (k as Keypair).publicKey())
        .sort()
        .join()
    )
      throw new Error(`approvals from ${took}`);
    const run = await carriedOk(
      ["execute", id, ...where, "--key-stdin", "--expect", id.slice(0, 12)],
      { stdin: [issuer.secret()] },
    );
    if (run.status !== "executed") throw new Error(`status ${run.status}`);
    const hash = (run.chunks as { txHash: string }[])[0]?.txHash as string;
    const rec = await horizon.transactions().transaction(hash).call();
    if (!rec.successful) throw new Error("the transaction failed");
    return `proposal ${id.slice(0, 12)}: two wallet-signed copies became two approvals and the payout ran ${explorer(hash)}; the changed transaction was refused (${msg.slice(0, 90)}...)`;
  },
);

await step(
  "an unsigned transaction made in Lab is adopted into a proposal, and the wrong ones are refused with the reason",
  async () => {
    const acct = await loadClassicAccount(horizon, classic);
    const build = (over: { source?: string; maxTime?: number | "none"; seq?: string } = {}) => {
      const b = new TransactionBuilder(
        new Account(over.source ?? classic, over.seq ?? acct.sequence),
        {
          fee: "100",
          networkPassphrase: network.passphrase,
          ...(over.maxTime === "none"
            ? {}
            : {
                timebounds: {
                  minTime: 0,
                  maxTime: over.maxTime ?? Math.floor(Date.now() / 1000) + 3600,
                },
              }),
        },
      ).addOperation(
        Operation.payment({ destination: authed.publicKey(), asset: Asset.native(), amount: "1" }),
      );
      if (over.maxTime === "none") b.setTimeout(0);
      return b.build().toXDR();
    };
    const dir = mkdtempSync(scratch.path("lab-"));
    const put = (name: string, text: string): string => {
      const f = join(dir, name);
      writeFileSync(f, text);
      return f;
    };
    const ann = as("ann");
    const tries: [string, string, RegExp][] = [
      ["other.xdr", build({ source: authed.publicKey() }), /not the treasury/],
      ["noexpiry.xdr", build({ maxTime: "none" }), /no expiry/],
      [
        "used.xdr",
        build({ seq: (BigInt(acct.sequence) - 3n).toString() }),
        /already been used or passed/,
      ],
    ];
    const reasons: string[] = [];
    for (const [name, xdrText, re] of tries) {
      const r = await carried(
        [
          "adopt",
          put(name, xdrText),
          ...where,
          "--treasury",
          classic,
          ...book,
          ...ann.args,
          "--yes",
          "--json",
        ],
        { stdin: ann.stdin },
      );
      const m = (r.json.error as { message: string } | undefined)?.message ?? "";
      if (r.code === 0 || !re.test(m)) throw new Error(`${name}: ${r.code} ${m}`);
      reasons.push(m.slice(0, 70));
    }
    const lab = build();
    const good = await carriedOk(
      [
        "adopt",
        put("good.xdr", lab),
        ...where,
        "--treasury",
        classic,
        ...book,
        "--label",
        "made in Lab",
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    adoptedId = good.id as string;
    const view = await carriedOk(["verify", adoptedId, ...where]);
    if (view.ok !== true) throw new Error("the adopted proposal does not verify");
    const hashOf = (x: string): string =>
      Buffer.from(TransactionBuilder.fromXDR(x, network.passphrase).hash()).toString("hex");
    if (hashOf(await sameChunkXdr(adoptedId)) !== hashOf(lab))
      throw new Error("the proposal is not the transaction that was built elsewhere");
    return `proposal ${adoptedId.slice(0, 12)} adopted from a transaction built elsewhere, decoded and verified; refused: ${reasons.join(" | ")}`;
  },
);

await step(
  "sequence slots: a second payout on a taken number is named and needs the typed id; --after-open queues it; a cancelled first one is an abandoned slot with two ways out, and a revocation frees the second",
  async () => {
    const ann = as("ann");
    const file = csvOf([`${authed.publicKey()},2,,`]);
    const clash = await carried(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payees-file",
        file,
        ...book,
        ...ann.args,
        "--yes",
        "--json",
      ],
      { stdin: ann.stdin },
    );
    const cm = (clash.json.error as { message: string } | undefined)?.message ?? "";
    if (clash.code === 0 || !/--yes is not accepted/.test(cm))
      throw new Error(`the clash was not stopped: ${clash.code} ${cm}`);
    const holder = new RegExp(`already prepared by [^.]*${adoptedId.slice(0, 12)} chunk 1`);
    if (!holder.test(clash.stderr) || !/only one of the two can ever run/.test(clash.stderr))
      throw new Error(`no explanation: ${clash.stderr.slice(0, 300)}`);
    const second = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payees-file",
        file,
        "--after-open",
        ...book,
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const before = await carriedOk(["slots", ...where, "--treasury", classic]);
    const rows = before.slots as { proposal: string; slot: number; status: string }[];
    const a = rows.find((r) => r.proposal === adoptedId);
    const b = rows.find((r) => r.proposal === second.id);
    if (a?.status !== "next" || b?.status !== "waits" || b.slot !== 2)
      throw new Error(`slots: ${JSON.stringify(rows)}`);
    await carriedOk(["cancel", adoptedId, ...where, ...as("ann").args, "--yes"], {
      stdin: as("ann").stdin,
    });
    const after = await carriedOk(["slots", ...where, "--treasury", classic]);
    const stuck = after.stuck as string[];
    if (stuck.length === 0 || (after.options as string[]).length !== 2)
      throw new Error(`no way out offered: ${JSON.stringify(after)}`);
    const rev = await carriedOk(
      ["revoke", adoptedId, ...where, "--expect", adoptedId.slice(0, 12), ...as("ann").args],
      { stdin: as("ann").stdin },
    );
    for (const who of ["ann", "ben"]) {
      const k = as(who);
      await carriedOk(
        ["approve", rev.id, ...where, ...k.args, "--expect", (rev.id as string).slice(0, 12)],
        {
          stdin: k.stdin,
        },
      );
    }
    const run = await carriedOk(
      ["execute", rev.id, ...where, "--key-stdin", "--expect", (rev.id as string).slice(0, 12)],
      { stdin: [issuer.secret()] },
    );
    if (run.status !== "executed") throw new Error(`the revocation: ${run.status}`);
    const done = await carriedOk(["slots", ...where, "--treasury", classic]);
    const c = (done.slots as { proposal: string; status: string }[]).find(
      (r) => r.proposal === second.id,
    );
    if (c?.status !== "next") throw new Error(`the proposal behind it is ${c?.status}`);
    return `proposal ${(second.id as string).slice(0, 12)} waited on slot 2; after the first was cancelled the pool offered a revocation or a rebuild; the revocation ran ${explorer((run.chunks as { txHash: string }[])[0]?.txHash as string)} and the second is now next`;
  },
);

// ------------------------------------------------------------------ smart treasury

const funder = await funded("standard");
const payer = await funded();
const smartPayee = await funded();
let smart = "";
let payoutRule = 0;
await setup("a smart treasury with a spending limit of 100 XLM", async () => {
  const keyList = Object.values(signers);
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

await step(
  "a smart payout list is checked the same way: no contract at the address, a new account below the minimum, a mixed-asset list, a memo",
  async () => {
    const noContract = StrKey.encodeContract(Keypair.random().rawPublicKey());
    const fresh = Keypair.random();
    const file = csvOf([
      `${smartPayee.publicKey()},2,,`,
      `${noContract},1,,`,
      `${fresh.publicKey()},0.5,,`,
      `${memoReq.publicKey()},1,,`,
    ]);
    const r = await carried([
      "preflight",
      "smart",
      ...where,
      "--treasury",
      smart,
      "--rule",
      String(payoutRule),
      "--payees-file",
      file,
      ...book,
      "--json",
    ]);
    const by = new Map(
      (r.json.lines as { line: number; findings: { code: string }[] }[]).map((l) => [
        l.line,
        l.findings.map((f) => f.code),
      ]),
    );
    if (!by.get(3)?.includes("no-contract")) throw new Error(`line 3: ${by.get(3)}`);
    if (!by.get(4)?.includes("below-minimum")) throw new Error(`line 4: ${by.get(4)}`);
    if (!by.get(5)?.includes("memo-required")) throw new Error(`line 5: ${by.get(5)}`);
    const mixed = csvOf([`${smartPayee.publicKey()},2,,`, `${authed.publicKey()},3,${asset},`]);
    const m = await carried(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        smart,
        "--rule",
        String(payoutRule),
        "--payees-file",
        mixed,
        ...book,
        ...as("ann").args,
        "--yes",
      ],
      { stdin: as("ann").stdin },
    );
    if (m.code === 0 || !/moves one token/.test(m.stderr + m.stdout))
      throw new Error(`mixed list: ${m.stderr.slice(0, 300)}`);
    return "line 3 no contract, line 4 below the 1 XLM a new account needs, line 5 memo required (pay an M address); a two-asset list is refused with the way out";
  },
);

let smartId = "";
await step("the fixed smart list is proposed, approved and executed through carried", async () => {
  const fresh = Keypair.random();
  const file = csvOf([`${smartPayee.publicKey()},2,,`, `${fresh.publicKey()},3,,`]);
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
      "--payees-file",
      file,
      ...book,
      ...ann.args,
      "--yes",
    ],
    { stdin: ann.stdin },
  );
  smartId = made.id;
  for (const k of ["ben", "cai"]) {
    const a = as(k);
    await carriedOk(["approve", smartId, ...where, ...a.args, "--yes"], { stdin: a.stdin });
  }
  const run = await carriedOk(
    ["execute", smartId, ...where, "--key-stdin", "--expect", smartId.slice(0, 12)],
    { stdin: [payer.secret()] },
  );
  if (run.status !== "executed") throw new Error(`status ${run.status}`);
  const hashes = (run.chunks as { txHash: string }[]).map((c) => c.txHash);
  const acct = await horizon.loadAccount(fresh.publicKey());
  const bal = acct.balances.find((b) => b.asset_type === "native")?.balance;
  if (bal !== "3.0000000") throw new Error(`the new account holds ${bal}`);
  return `proposal ${smartId.slice(0, 12)}, the transfer created the account with 3 XLM; ${hashes.map(explorer).join(" ")}`;
});

// ------------------------------------------------------------------ a token that does more than the decode says

let feeToken = "";
let feeTreasury = "";
let feeRule = 0;
const feeCollector = await funded("small");
const feePayee = await funded("small");
const feeAnn = as("ann");
await setup(
  "a test-only token that takes a fee on every transfer, and a smart treasury that holds it",
  async () => {
    const wasm = readFileSync(
      repoPath("contracts", "test-artifacts", "motion_carried_test_token_fee.wasm"),
    );
    const up = await uploadWasm(server, network, funder, wasm);
    const dep = await deployContract(server, network, funder, up.wasmHash);
    feeToken = dep.contract;
    // Fee 1% from the start: the draft check sees it.
    await invokeAsSource(server, network, funder, {
      contract: feeToken,
      function: "init",
      args: [address(feeCollector.publicKey()), nativeToScVal(100, { type: "u32" })],
    });
    const keyList = Object.values(signers);
    const r = await setupSafeTreasury(server, network, {
      template: {
        signers: keyList.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
        tokens: [{ contract: feeToken, label: "FEE", limit: 100n * XLM }],
      },
      deployer: funder,
      approve: ed25519Approver(keyList, C.ed25519Verifier, 3),
    });
    feeTreasury = r.account;
    const state = await readSmartState(
      server,
      network,
      feeTreasury,
      TESTNET_READ_SOURCE,
      TESTNET_POLICIES,
      {},
    );
    feeRule = (state.rules.find((x) => x.name === "payout FEE") as { id: number }).id;
    const mint = await invokeAsSource(server, network, funder, {
      contract: feeToken,
      function: "mint",
      args: [address(feeTreasury), i128(50n * XLM)],
    });
    return `token ${feeToken} (wasm ${up.wasmHash.slice(0, 16)}), treasury ${feeTreasury} rule ${feeRule}, minted ${explorer(mint.hash)}`;
  },
);

await step(
  "reconciliation at drafting: the simulation shows 99 to the payee and 1 to a collector, the decode says 100, so no proposal is created",
  async () => {
    const r = await carried(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        feeTreasury,
        "--rule",
        String(feeRule),
        "--token",
        feeToken,
        "--payee",
        `${feePayee.publicKey()}:10`,
        ...book,
        ...feeAnn.args,
        "--yes",
        "--json",
      ],
      { stdin: feeAnn.stdin },
    );
    const msg = (r.json.error as { message: string } | undefined)?.message ?? "";
    if (
      r.code === 0 ||
      !/does not match what the decode shows/.test(msg) ||
      !/decode says 100000000 base units/.test(msg) ||
      !/moves 99000000 base units/.test(msg) ||
      !/moves 1000000 base units/.test(msg)
    )
      throw new Error(`${r.code}: ${msg || r.stdout}`);
    if ((await inPool(feeTreasury)) !== 0) throw new Error("the pool holds a proposal for it");
    return msg.replace(/\n/g, " | ");
  },
);

await step(
  "reconciliation at execution: a token that took no fee when the proposal was drafted and announces one afterwards (as transfer events, which is what the event layer reads) is stopped before anything is sent",
  async () => {
    requireTerminal();
    await invokeAsSource(server, network, funder, {
      contract: feeToken,
      function: "set_fee",
      args: [nativeToScVal(0, { type: "u32" })],
    });
    // The token is unknown to the product, so the decode carries a warning and --yes is refused:
    // the creator reads the screen and answers on a terminal, as a person would.
    const typed = await carriedTyped(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        feeTreasury,
        "--rule",
        String(feeRule),
        "--token",
        feeToken,
        "--payee",
        `${feePayee.publicKey()}:10`,
        ...book,
        "--key",
        "ann",
        "--keys-dir",
        keys,
      ],
      [
        { expect: /Passphrase for key/, send: PASS },
        { expect: /\[y\/N\]/, send: "y" },
        { expect: /Type its last 8 characters/, send: feePayee.publicKey().slice(-8) },
      ],
    );
    const id = /Posted proposal ([0-9a-f]{64})/.exec(typed.screen)?.[1];
    if (typed.code !== 0 || !id)
      throw new Error(`the proposal was not posted:\n${typed.screen.slice(-600)}`);
    for (const k of ["ben", "cai"]) {
      const a = as(k);
      await carriedOk(["approve", id, ...where, ...a.args, "--expect", id.slice(0, 12)], {
        stdin: a.stdin,
      });
    }
    const flip = await invokeAsSource(server, network, funder, {
      contract: feeToken,
      function: "set_fee",
      args: [nativeToScVal(100, { type: "u32" })],
    });
    const before = (await loadClassicAccount(horizon, payer.publicKey())).sequence;
    const r = await carried(
      ["execute", id, ...where, "--key-stdin", "--expect", id.slice(0, 12), "--json"],
      { stdin: [payer.secret()] },
    );
    const msg = (r.json.error as { message: string } | undefined)?.message ?? "";
    if (r.code === 0 || !/does not match what the signers approved/.test(msg))
      throw new Error(`${r.code}: ${msg || r.stdout}`);
    if ((await loadClassicAccount(horizon, payer.publicKey())).sequence !== before)
      throw new Error("the payer's sequence moved: something was sent");
    return `proposal ${id.slice(0, 12)} was drafted with the fee off; the fee was switched on ${explorer(flip.hash)}; the execution was refused: ${msg.replace(/\n/g, " | ")}`;
  },
);

// ------------------------------------------------------------------ a payout closes, two lines to one payee

await step(
  "a destination that was closed after drafting is refused at execution, before anything is sent: no fee is burned",
  async () => {
    const closing = await funded("small");
    const file = csvOf([`${closing.publicKey()},3,,`]);
    const ann = as("ann");
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classic,
        "--payees-file",
        file,
        "--after-open",
        ...book,
        ...ann.args,
        "--yes",
      ],
      { stdin: ann.stdin },
    );
    const id = made.id as string;
    for (const k of ["ben", "cai"]) {
      const a = as(k);
      await carriedOk(["approve", id, ...where, ...a.args, "--yes"], { stdin: a.stdin });
    }
    const merge = await classicTx(closing, [
      Operation.accountMerge({ destination: funder.publicKey() }) as never,
    ]);
    const before = (await loadClassicAccount(horizon, classic)).sequence;
    const funds = async (): Promise<string> =>
      `${await nativeBalance(classic)} ${await nativeBalance(payer.publicKey())} ${(await loadClassicAccount(horizon, payer.publicKey())).sequence}`;
    const untouched = await funds();
    const r = await carried(
      ["execute", id, ...where, "--key-stdin", "--expect", id.slice(0, 12), "--json"],
      { stdin: [payer.secret()] },
    );
    const msg = (r.json.error as { message: string } | undefined)?.message ?? r.stderr;
    if (r.code === 0 || !/would fail now/.test(msg + r.stderr))
      throw new Error(`${r.code}: ${msg}`);
    if (!/closed since the proposal was drafted/.test(r.stderr + msg))
      throw new Error(`the finding does not say the account was closed: ${r.stderr}`);
    const after = (await loadClassicAccount(horizon, classic)).sequence;
    if (before !== after) throw new Error(`the treasury's sequence moved: ${before} to ${after}`);
    if ((await funds()) !== untouched)
      throw new Error("a fee was paid or the payer sent something");
    return `proposal ${id.slice(0, 12)}; the payee was merged away ${explorer(merge)}; execute refused and the treasury's sequence stayed ${after}`;
  },
);

await step(
  "in the check, two lines to one missing account are treated as one creation, and two lines to one trustline are judged together against its limit",
  async () => {
    const fresh = Keypair.random();
    const twice = await carried([
      "preflight",
      "classic",
      ...where,
      "--treasury",
      classic,
      "--payee",
      `${fresh.publicKey()}:3`,
      "--payee",
      `${fresh.publicKey()}:4`,
      "--create-accounts",
      ...book,
      "--json",
    ]);
    const second = (twice.json.lines as { findings: { code: string }[] }[])[1];
    if (twice.code !== 0 || !second?.findings.some((f) => f.code === "created-earlier"))
      throw new Error(`two lines to one new account: ${twice.code} ${twice.stderr}`);
    const limited = await funded("small");
    await classicTx(limited, [Operation.changeTrust({ asset: USD, limit: "100" }) as never]);
    await classicTx(issuer, [
      Operation.setTrustLineFlags({
        trustor: limited.publicKey(),
        asset: USD,
        flags: { authorized: true },
      }) as never,
    ]);
    const sixty = await carried([
      "preflight",
      "classic",
      ...where,
      "--treasury",
      classic,
      "--payee",
      `${limited.publicKey()},60,${asset}`,
      "--payee",
      `${limited.publicKey()},60,${asset}`,
      ...book,
      "--json",
    ]);
    const codes = (sixty.json.lines as { findings: { code: string }[] }[]).map((l) =>
      l.findings.map((f) => f.code),
    );
    if (sixty.code !== 1 || !codes[1]?.includes("line-full") || codes[0]?.includes("line-full"))
      throw new Error(
        `two lines of 60 against a limit of 100: ${sixty.code} ${JSON.stringify(codes)}`,
      );
    return `the second of two new-account lines follows the first; of two lines of 60 to a payee trusting 100 only the second is blocked`;
  },
);

// ------------------------------------------------------------------ a token with six decimals

let sixToken = "";
let sixTreasury = "";
let sixRule = 0;
const sixPayee = await funded("small");
await setup(
  "a test-only token with 6 decimals (not 7), and a smart treasury that holds 5000 of it",
  async () => {
    const wasm = readFileSync(
      repoPath("contracts", "test-artifacts", "motion_carried_test_token_decimals.wasm"),
    );
    const up = await uploadWasm(server, network, funder, wasm);
    const dep = await deployContract(server, network, funder, up.wasmHash);
    sixToken = dep.contract;
    await invokeAsSource(server, network, funder, {
      contract: sixToken,
      function: "init",
      args: [nativeToScVal(6, { type: "u32" })],
    });
    const keyList = Object.values(signers);
    const r = await setupSafeTreasury(server, network, {
      template: {
        signers: keyList.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
        tokens: [{ contract: sixToken, label: "SIX", limit: 100_000n * 1_000_000n }],
      },
      deployer: funder,
      approve: ed25519Approver(keyList, C.ed25519Verifier, 3),
    });
    sixTreasury = r.account;
    const state = await readSmartState(
      server,
      network,
      sixTreasury,
      TESTNET_READ_SOURCE,
      TESTNET_POLICIES,
      {},
    );
    sixRule = (state.rules.find((x) => x.name === "payout SIX") as { id: number }).id;
    const mint = await invokeAsSource(server, network, funder, {
      contract: sixToken,
      function: "mint",
      args: [address(sixTreasury), i128(5000n * 1_000_000n)],
    });
    return `token ${sixToken}, treasury ${sixTreasury} rule ${sixRule}, minted ${explorer(mint.hash)}`;
  },
);

await step(
  "an amount with more places than the token has decimals is refused before anything is created, and a wrong --decimals is refused",
  async () => {
    const base = [
      "preflight",
      "smart",
      ...where,
      "--treasury",
      sixTreasury,
      "--rule",
      String(sixRule),
      "--token",
      sixToken,
      ...book,
      "--json",
    ];
    const tooFine = await carried([...base, "--payee", `${sixPayee.publicKey()}:100.1234567`]);
    const codes = (tooFine.json.lines as { findings: { code: string }[] }[])[0]?.findings.map(
      (f) => f.code,
    );
    if (tooFine.code !== 1 || !codes?.includes("decimals-mismatch"))
      throw new Error(`7 places on a 6-decimal token: ${tooFine.code} ${tooFine.stderr}`);
    const made = await carried(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        sixTreasury,
        "--rule",
        String(sixRule),
        "--token",
        sixToken,
        "--payee",
        `${sixPayee.publicKey()}:100.1234567`,
        ...book,
        ...as("ann").args,
        "--yes",
      ],
      { stdin: as("ann").stdin },
    );
    if (made.code === 0 || !/blocked lines?: nothing was created\./.test(made.stderr))
      throw new Error(`the proposal was not refused for the amount: ${made.stderr.slice(-300)}`);
    if ((await inPool(sixTreasury)) !== 0) throw new Error("the pool holds a proposal for it");
    const wrong = await carried([
      ...base,
      "--payee",
      `${sixPayee.publicKey()}:100`,
      "--decimals",
      "7",
    ]);
    const msg = (wrong.json.error as { message: string } | undefined)?.message ?? "";
    if (wrong.code === 0 || !/does not match the token: it reports 6 decimals/.test(msg))
      throw new Error(`--decimals 7: ${wrong.code} ${msg}`);
    const fine = await carried([...base, "--payee", `${sixPayee.publicKey()}:100`]);
    if (fine.code !== 0) throw new Error(`"100" was refused: ${fine.stderr}`);
    return `100.1234567 refused (${codes.join("+")}); --decimals 7 refused: ${msg.split("\n")[0]}; "100" accepted and read as 100 tokens at the token's own scale`;
  },
);

await step(
  "a payout of 100 of a 6-decimal token moves exactly 100 tokens (100000000 base units), read with the token's own decimals, and the approver's screen shows the same 100",
  async () => {
    const parsed = parsePayeeArgs([`${sixPayee.publicKey()}:100`], {
      kind: "smart",
      defaultAsset: { kind: "contract", contract: sixToken },
    });
    const facts = await gatherFacts(server, {
      lines: parsed.lines,
      treasury: sixTreasury,
      kind: "smart",
      network,
      source: TESTNET_READ_SOURCE,
    });
    const dec = facts.decimals.get(sixToken);
    if (dec !== 6) throw new Error(`decimals read as ${dec}`);
    const payout = smartPayoutOf(parsed.lines, network.passphrase, dec);
    const now = (): number => Math.floor(Date.now() / 1000);
    const live = () =>
      readSmartState(server, network, sixTreasury, TESTNET_READ_SOURCE, TESTNET_POLICIES, {});
    let p = openProposal(
      await createSmartPayout(server, network, {
        account: sixTreasury,
        creator: funder.publicKey(),
        sourceAccount: TESTNET_READ_SOURCE,
        token: payout.token,
        lines: payout.lines,
        payoutRuleId: sixRule,
        now: now(),
        directory: TESTNET_POLICIES,
        units: {},
      }),
      now(),
    );
    for (const k of Object.values(signers).slice(0, 2)) {
      const state = await live();
      p = await addApprovalSession(
        p,
        {
          signer: signerId(ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
          approvals: p.chunks.map((c) => ({
            scheme: "smart" as const,
            approval: signEd25519(c.signable as never, k, C.ed25519Verifier),
          })),
        },
        { now: now(), ledger: state.ledger, rules: state.rules },
      );
    }
    const state = await live();
    // What an approver reads: the token's decimals come from the chain, not from a default of seven.
    const read = await readTokenUnits(
      server,
      network,
      TESTNET_READ_SOURCE,
      tokensNamed(
        p.chunks.map((c) => c.signable as SmartProposal),
        state.rules,
      ),
    );
    const shown = inspectProposal(p, { ...state, units: read.units }, read.units)
      .chunks.flatMap((c) => c.decode.lines.map((l) => l.text))
      .join("\n");
    if (!/: 100 \(its base units read with the 6 decimals the token reports\)/.test(shown))
      throw new Error(`the approver's screen does not show 100: ${shown}`);
    p = applyRevalidation(p, revalidateProposal(p, state), now());
    p = await executeSmartProposal(p, {
      server,
      network,
      directory: TESTNET_POLICIES,
      payer: funder,
      units: {},
    });
    if (p.status !== "executed") throw new Error(`status ${p.status}`);
    const held = scValToNative(
      await readContract(server, network, TESTNET_READ_SOURCE, sixToken, "balance", [
        address(sixPayee.publicKey()),
      ]),
    ) as bigint;
    if (held !== 100_000_000n) throw new Error(`the payee holds ${held} base units`);
    return `proposal ${p.id.slice(0, 12)}: the payee holds ${held} base units of a 6-decimal token, which is 100 tokens; ${p.chunks.map((c) => (c.txHash ? explorer(c.txHash) : "")).join(" ")}`;
  },
);

stopPools();
scratch.remove();
finish("Payout composer and preflight");
