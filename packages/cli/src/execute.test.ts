import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  addApprovalSession,
  applyRevalidation,
  beginChunk,
  createClassicPayout,
  openProposal,
  type PoolClient,
  type PoolProposal,
  type Proposal,
  revalidateProposal,
  sentRecordOf,
  signClassic,
  syncSentNotes,
  TESTNET,
} from "@motion-carried/core";
import type { Horizon } from "@stellar/stellar-sdk";
import { Keypair } from "@stellar/stellar-sdk";
import { execute } from "./commands/execute.js";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";
import { saveKey } from "./keystore.js";
import { fileSentNotes, loadSent, saveSent } from "./sent.js";

const NOW = 1_800_000_000;

// execute remembers the payees it paid; keep that out of the real config directory.
const payeeHome = mkdtempSync(join(tmpdir(), "carried-payees-"));
process.env.CARRIED_PAYEES_DIR = payeeHome;
after(() => {
  rmSync(payeeHome, { recursive: true, force: true });
  delete process.env.CARRIED_PAYEES_DIR;
});

function io(): { io: Io; err: string[] } {
  const err: string[] = [];
  return {
    err,
    io: {
      out: () => undefined,
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => {
        throw new Error("no input");
      },
    },
  };
}

/** A classic payout with both signers' approvals, as a pool would hold it. */
async function readyProposal(): Promise<{ p: Proposal; treasury: Keypair; signers: Keypair[] }> {
  const treasury = Keypair.random();
  const signers = [Keypair.random(), Keypair.random()];
  let p = openProposal(
    createClassicPayout({
      account: treasury.publicKey(),
      creator: (signers[0] as Keypair).publicKey(),
      accountSequence: "100",
      lines: [{ to: Keypair.random().publicKey(), amount: "12.5" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    }),
    NOW,
  );
  for (const k of signers) {
    p = await addApprovalSession(
      p,
      {
        signer: k.publicKey(),
        approvals: p.chunks.map((c) => ({
          scheme: "classic" as const,
          signature: signClassic(c.signable as never, k),
        })),
      },
      { now: NOW },
    );
  }
  const account = (seq: string) => ({
    id: treasury.publicKey(),
    sequence: seq,
    signers: signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
    thresholds: { low: 1, medium: 2, high: 2 },
  });
  p = applyRevalidation(p, revalidateProposal(p, { now: NOW, account: account("100") }), NOW);
  return { p, treasury, signers };
}

const horizonFor = (
  treasury: Keypair,
  signers: Keypair[],
  sequence: string,
  landed: string | undefined,
  submitted: string[],
): Horizon.Server =>
  ({
    loadAccount: async () => ({
      accountId: () => treasury.publicKey(),
      sequenceNumber: () => sequence,
      signers: signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
    }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          if (hash !== landed)
            throw Object.assign(new Error("not found"), { response: { status: 404 } });
          return { hash, successful: true, ledger_attr: 9 };
        },
      }),
    }),
    submitTransaction: async (tx: { hash: () => Uint8Array }) => {
      submitted.push(Buffer.from(tx.hash()).toString("hex"));
      return { ledger: 11 };
    },
    feeStats: async () => ({ fee_charged: { p90: "100" } }),
  }) as unknown as Horizon.Server;

function clientFor(p: Proposal, told: string[]): PoolClient {
  let paid = false;
  return {
    fetch: async (): Promise<PoolProposal> => ({
      proposal: paid
        ? ({
            ...p,
            status: "executed",
            chunks: p.chunks.map((c) => ({ ...c, state: "executed" })),
          } as Proposal)
        : p,
      proof: { kind: "approval", signer: "x" },
      version: 1,
      serverTime: NOW,
    }),
    recordExecution: async (_id: string, chunk: number, tx: string) => {
      paid = true;
      told.push(`${chunk}:${tx}`);
      return { settled: true, state: "executed" };
    },
  } as unknown as PoolClient;
}

const args = (p: Proposal, dir: string) => ({
  positionals: [p.id],
  // These tests are about the note of a sent transaction, so the fee is the one the transaction carries.
  options: {
    expect: p.id.slice(0, 12),
    "skip-preflight": true,
    "state-dir": dir,
    "no-bump": true,
  } as Record<string, string | boolean>,
});

test("a transaction noted before a crash is settled from the chain on the next execute and is not sent again", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  try {
    // The crash: the transaction was sent and noted, then this process died.
    const chunk = p.chunks[0]?.signable as { txHash: string };
    const sent = beginChunk(p, 0, { txHash: chunk.txHash, at: NOW, validUntil: NOW + 100_000 });
    const record = sentRecordOf(sent, 0);
    assert.ok(record);
    saveSent(dir, record);
    assert.equal(statSync(join(dir, readdirSync(dir)[0] as string)).mode & 0o777, 0o600);

    const submitted: string[] = [];
    const told: string[] = [];
    const out = io();
    const ctx = makeContext(
      { pool: "http://pool.test" },
      out.io,
      {},
      {
        now: () => NOW + 10,
        client: () => clientFor(p, told),
        horizon: () => horizonFor(treasury, signers, "101", chunk.txHash, submitted),
      },
    );
    const status = await execute.run(args(p, dir) as never, ctx);
    assert.equal(status, 0, out.err.join(""));
    assert.deepEqual(submitted, [], "nothing was sent again");
    assert.deepEqual(told, [`0:${chunk.txHash}`], "the pool was told what the chain shows");
    assert.equal(readdirSync(dir).length, 0, "the note is removed once the chunk is settled");
    assert.match(out.err.join(""), /Earlier transaction for chunk 1[^\n]*executed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A run on a proposal whose chunk was sent from this machine earlier and left a note; the chain shows it or not. */
async function runWithNote(sequence: string, landed = false, checkPayout = false) {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  const chunk = p.chunks[0]?.signable as { txHash: string };
  const sent = beginChunk(p, 0, { txHash: chunk.txHash, at: NOW, validUntil: NOW + 100_000 });
  saveSent(dir, sentRecordOf(sent, 0) as never);
  const submitted: string[] = [];
  const looked: string[] = [];
  const base = horizonFor(
    treasury,
    signers,
    sequence,
    landed ? chunk.txHash : undefined,
    submitted,
  );
  const horizon = {
    ...base,
    loadAccount: base.loadAccount.bind(base),
    transactions: () => ({
      transaction: (hash: string) => {
        looked.push(hash);
        return base.transactions().transaction(hash);
      },
    }),
  } as unknown as Horizon.Server;
  const out = io();
  const ctx = makeContext(
    { pool: "http://pool.test" },
    out.io,
    {},
    {
      now: () => NOW + 10,
      pause: async () => undefined,
      client: () => clientFor(p, []),
      horizon: () => horizon,
      rpc: () => {
        throw new Error("the payout was checked against the chain");
      },
    },
  );
  const a = args(p, dir);
  if (checkPayout) delete a.options["skip-preflight"];
  try {
    const status: { status?: number; error?: Error } = await execute
      .run(a as never, ctx)
      .then((s) => ({ status: s }))
      .catch((error: Error) => ({ error }));
    return {
      ...status,
      submitted,
      looked,
      hash: chunk.txHash,
      err: out.err.join(""),
      left: loadSent(dir, "testnet", p.id).records.length,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a noted transaction the chain never shows, on an account that has not reached its sequence number, is looked up a few times and then sent again", async () => {
  const r = await runWithNote("100");
  assert.equal(r.status, 0, r.err);
  assert.equal(
    r.looked.filter((h) => h === r.hash).length >= 6,
    true,
    "looked up several times first",
  );
  assert.equal(r.submitted.length, 1, "the same signed transaction was sent again");
  assert.equal(r.submitted[0], r.hash);
  assert.match(r.err, /Earlier transaction for chunk 1[^\n]*released/);
});

test("a noted transaction that landed is settled before the payout is checked, so the check never calls it a failure", async () => {
  const r = await runWithNote("101", true, true);
  assert.equal(r.status, 0, r.error?.message ?? r.err);
  assert.deepEqual(r.submitted, []);
});

test("a noted transaction that is not on the chain while the account has used its number stops the run and prints the hash", async () => {
  const r = await runWithNote("101");
  assert.match(r.error?.message ?? "", /Nothing was sent/);
  assert.deepEqual(r.submitted, []);
  assert.ok(r.err.includes(r.hash), "the hash is printed");
  assert.match(r.err, /unknown/);
  assert.equal(r.left, 1, "the note stays for the next run");
});

test("the note is written before the transaction is sent and removed after it settles", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  try {
    const seen: number[] = [];
    const submitted: string[] = [];
    const base = horizonFor(treasury, signers, "100", undefined, submitted);
    const horizon = {
      ...base,
      loadAccount: base.loadAccount.bind(base),
      submitTransaction: async (tx: never) => {
        seen.push(loadSent(dir, "testnet", p.id).records.length);
        return (
          base as unknown as { submitTransaction: (t: never) => Promise<unknown> }
        ).submitTransaction(tx);
      },
    } as unknown as Horizon.Server;
    const told: string[] = [];
    const ctx = makeContext(
      { pool: "http://pool.test" },
      io().io,
      {},
      {
        now: () => NOW + 10,
        client: () => clientFor(p, told),
        horizon: () => horizon,
      },
    );
    assert.equal(await execute.run(args(p, dir) as never, ctx), 0);
    assert.deepEqual(seen, [1], "the note was on disk when the network was called");
    assert.equal(submitted.length, 1);
    assert.equal(existsSync(dir) ? readdirSync(dir).length : 0, 0, "and it is gone afterwards");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a note of another proposal, or one that cannot be read, never hides the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  try {
    syncSentNotes(fileSentNotes(dir), {
      chunks: [],
      id: "a".repeat(64),
      network: "testnet",
    } as never);
    assert.deepEqual(loadSent(dir, "testnet", "b".repeat(64)), { records: [], unreadable: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--fee-payer sends the chunk inside a fee bump paid by that key, and records the chunk's own hash", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  const keys = mkdtempSync(join(tmpdir(), "carried-keys-"));
  try {
    const payer = Keypair.random();
    await saveKey(keys, "fees", payer, "a long enough passphrase", NOW);
    const sentTx: { feeSource?: string; innerHash?: string }[] = [];
    const base = horizonFor(treasury, signers, "100", undefined, []);
    const horizon = {
      loadAccount: async (id: string) =>
        id === treasury.publicKey()
          ? base.loadAccount(id)
          : {
              accountId: () => id,
              sequenceNumber: () => "1",
              signers: [{ key: id, weight: 1, type: "ed25519_public_key" }],
              thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 },
              balances: [{ asset_type: "native", balance: "100.0000000" }],
              subentry_count: 0,
            },
      transactions: base.transactions.bind(base),
      feeStats: async () => ({ fee_charged: { p90: "400" } }),
      submitTransaction: async (tx: {
        feeSource?: string;
        innerTransaction?: { hash: () => Uint8Array };
      }) => {
        sentTx.push({
          ...(tx.feeSource === undefined ? {} : { feeSource: tx.feeSource }),
          ...(tx.innerTransaction
            ? { innerHash: Buffer.from(tx.innerTransaction.hash()).toString("hex") }
            : {}),
        });
        return { ledger: 12 };
      },
    } as unknown as Horizon.Server;
    const told: string[] = [];
    const out = io();
    const lines = ["a long enough passphrase"];
    out.io.stdinLine = async () => lines.shift() ?? "";
    const ctx = makeContext(
      { pool: "http://pool.test" },
      out.io,
      {},
      {
        now: () => NOW + 10,
        client: () => clientFor(p, told),
        horizon: () => horizon,
      },
    );
    const a = args(p, dir);
    delete a.options["no-bump"];
    a.options["fee-payer"] = "fees";
    a.options["keys-dir"] = keys;
    a.options["passphrase-stdin"] = true;
    assert.equal(await execute.run(a as never, ctx), 0, out.err.join(""));
    assert.equal(sentTx.length, 1);
    assert.equal(sentTx[0]?.feeSource, payer.publicKey());
    const first = p.chunks[0];
    assert.ok(first);
    const chunkHash = (first.signable as { txHash: string }).txHash;
    assert.equal(sentTx[0]?.innerHash, chunkHash);
    assert.equal(told[0], `0:${chunkHash}`);
    const b = args(p, dir);
    b.options.fee = "500";
    await assert.rejects(
      execute.run(b as never, ctx),
      /--no-bump sends the transaction as it was signed/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keys, { recursive: true, force: true });
  }
});

/** A horizon whose submissions are kept as sent, with the payer's account present unless `payerMissing`. */
function recordingHorizon(
  treasury: Keypair,
  signers: Keypair[],
  stats: { p50: string; p90: string },
  seen: { feeSource?: string; fee: string; inner?: string }[],
  payerMissing = false,
  payerWeight = 1,
  payerBalance = "100.0000000",
): Horizon.Server {
  const base = horizonFor(treasury, signers, "100", undefined, []);
  return {
    transactions: base.transactions.bind(base),
    feeStats: async () => ({ fee_charged: stats }),
    loadAccount: async (id: string) => {
      if (payerMissing && id !== treasury.publicKey()) {
        throw Object.assign(new Error("not found"), { response: { status: 404 } });
      }
      if (id !== treasury.publicKey()) {
        // The payer's own account: it signs for itself with `payerWeight`.
        return {
          accountId: () => id,
          sequenceNumber: () => "1",
          signers: [{ key: id, weight: payerWeight, type: "ed25519_public_key" }],
          thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 },
          balances: [{ asset_type: "native", balance: payerBalance }],
          subentry_count: 0,
        };
      }
      return base.loadAccount(id);
    },
    submitTransaction: async (tx: {
      feeSource?: string;
      fee: string;
      innerTransaction?: { hash: () => Uint8Array };
    }) => {
      seen.push({
        ...(tx.feeSource === undefined ? {} : { feeSource: tx.feeSource }),
        fee: tx.fee,
        ...(tx.innerTransaction
          ? { inner: Buffer.from(tx.innerTransaction.hash()).toString("hex") }
          : {}),
      });
      return { ledger: 12 };
    },
  } as unknown as Horizon.Server;
}

test("execute sends a classic chunk as a fee-bump from the key that runs it, at the market rate, with --fee overriding", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  const keys = mkdtempSync(join(tmpdir(), "carried-keys-"));
  try {
    const executor = Keypair.random();
    await saveKey(keys, "runner", executor, "a long enough passphrase", NOW);
    const seen: { feeSource?: string; fee: string; inner?: string }[] = [];
    const horizon = recordingHorizon(treasury, signers, { p50: "100", p90: "400" }, seen);
    const out = io();
    const lines = ["a long enough passphrase"];
    out.io.stdinLine = async () => lines.shift() ?? "";
    const ctx = makeContext(
      { pool: "http://pool.test" },
      out.io,
      {},
      { now: () => NOW + 10, client: () => clientFor(p, []), horizon: () => horizon },
    );
    const a = args(p, dir);
    delete a.options["no-bump"];
    a.options.key = "runner";
    a.options["keys-dir"] = keys;
    a.options["passphrase-stdin"] = true;
    assert.equal(await execute.run(a as never, ctx), 0, out.err.join(""));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.feeSource, executor.publicKey(), "the executor pays the bump");
    // One operation plus the wrapper, at 1.5 times the 90th percentile (600 per operation).
    assert.equal(seen[0]?.fee, String(600 * 2));
    const first = p.chunks[0]?.signable as { txHash: string };
    assert.equal(
      seen[0]?.inner,
      first.txHash,
      "the signed transaction is the one every signer approved",
    );
    const shown = out.err.join("");
    assert.match(shown, /Fee: likely about 0\.00002 XLM, paid by G[A-Z0-9]+ through a fee-bump/);
    assert.match(shown, /this run charges the treasury nothing/);
    assert.doesNotMatch(shown, /at most|maximum/i);

    // The same run with --fee 2000 offers 2000 per operation.
    const again = await readyProposal();
    const seen2: { feeSource?: string; fee: string; inner?: string }[] = [];
    const lines2 = ["a long enough passphrase"];
    const out2 = io();
    out2.io.stdinLine = async () => lines2.shift() ?? "";
    const ctx2 = makeContext(
      { pool: "http://pool.test" },
      out2.io,
      {},
      {
        now: () => NOW + 10,
        client: () => clientFor(again.p, []),
        horizon: () =>
          recordingHorizon(again.treasury, again.signers, { p50: "100", p90: "400" }, seen2),
      },
    );
    const b = args(again.p, dir);
    delete b.options["no-bump"];
    b.options.key = "runner";
    b.options.fee = "2000";
    b.options["keys-dir"] = keys;
    b.options["passphrase-stdin"] = true;
    assert.equal(await execute.run(b as never, ctx2), 0, out2.err.join(""));
    assert.equal(seen2[0]?.fee, String(2000 * 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keys, { recursive: true, force: true });
  }
});

test("execute on a classic proposal without a key is refused in plain words, and nothing is sent", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  try {
    const seen: { feeSource?: string; fee: string }[] = [];
    const ctx = makeContext(
      { pool: "http://pool.test" },
      io().io,
      {},
      {
        now: () => NOW + 10,
        client: () => clientFor(p, []),
        horizon: () => recordingHorizon(treasury, signers, { p50: "100", p90: "100" }, seen),
      },
    );
    const a = args(p, dir);
    delete a.options["no-bump"];
    await assert.rejects(execute.run(a as never, ctx), /needs a funded key[\s\S]*--no-bump/);
    assert.equal(seen.length, 0);
    // The escape hatch cannot be mixed with a bump's options.
    const b = args(p, dir);
    b.options.fee = "300";
    await assert.rejects(
      execute.run(b as never, ctx),
      /--no-bump sends the transaction as it was signed/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("execute refuses a fee-bump key that has no account, before anything is sent", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  const keys = mkdtempSync(join(tmpdir(), "carried-keys-"));
  try {
    await saveKey(keys, "empty", Keypair.random(), "a long enough passphrase", NOW);
    const seen: { feeSource?: string; fee: string }[] = [];
    const out = io();
    out.io.stdinLine = async () => "a long enough passphrase";
    const ctx = makeContext(
      { pool: "http://pool.test" },
      out.io,
      {},
      {
        now: () => NOW + 10,
        client: () => clientFor(p, []),
        horizon: () => recordingHorizon(treasury, signers, { p50: "100", p90: "100" }, seen, true),
      },
    );
    const a = args(p, dir);
    delete a.options["no-bump"];
    a.options.key = "empty";
    a.options["keys-dir"] = keys;
    a.options["passphrase-stdin"] = true;
    await assert.rejects(
      execute.run(a as never, ctx),
      /has no account on the testnet: fund it first/,
    );
    assert.equal(seen.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keys, { recursive: true, force: true });
  }
});

test("execute refuses a fee-bump payer whose own account its key cannot sign for, before anything is sent", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  const keys = mkdtempSync(join(tmpdir(), "carried-keys-"));
  try {
    const executor = Keypair.random();
    await saveKey(keys, "runner", executor, "a long enough passphrase", NOW);
    const seen: { feeSource?: string; fee: string; inner?: string }[] = [];
    const horizon = recordingHorizon(treasury, signers, { p50: "100", p90: "400" }, seen, false, 0);
    const out = io();
    const lines = ["a long enough passphrase"];
    out.io.stdinLine = async () => lines.shift() ?? "";
    const ctx = makeContext(
      { pool: "http://pool.test" },
      out.io,
      {},
      { now: () => NOW + 10, client: () => clientFor(p, []), horizon: () => horizon },
    );
    const a = args(p, dir);
    delete a.options["no-bump"];
    a.options.key = "runner";
    a.options["keys-dir"] = keys;
    a.options["passphrase-stdin"] = true;
    await assert.rejects(execute.run(a as never, ctx), /cannot sign for its own account alone/);
    assert.equal(seen.length, 0, "nothing was sent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keys, { recursive: true, force: true });
  }
});

test("execute refuses a fee-bump payer whose account cannot cover the largest bid, before anything is sent", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  const keys = mkdtempSync(join(tmpdir(), "carried-keys-"));
  try {
    await saveKey(keys, "runner", Keypair.random(), "a long enough passphrase", NOW);
    const seen: { feeSource?: string; fee: string; inner?: string }[] = [];
    // Two entries of reserve is 1 XLM, so 1.00005 leaves 500 stroops; the bid is 600 per operation for one operation and the wrapper, 1200.
    const horizon = recordingHorizon(
      treasury,
      signers,
      { p50: "100", p90: "400" },
      seen,
      false,
      1,
      "1.0000500",
    );
    const out = io();
    out.io.stdinLine = async () => "a long enough passphrase";
    const ctx = makeContext(
      { pool: "http://pool.test" },
      out.io,
      {},
      { now: () => NOW + 10, client: () => clientFor(p, []), horizon: () => horizon },
    );
    const a = args(p, dir);
    delete a.options["no-bump"];
    a.options.key = "runner";
    a.options["keys-dir"] = keys;
    a.options["passphrase-stdin"] = true;
    await assert.rejects(
      execute.run(a as never, ctx),
      /holds 0\.00005 XLM above its reserve, and the largest fee-bump here bids up to 0\.00012 XLM/,
    );
    assert.equal(seen.length, 0, "nothing was sent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keys, { recursive: true, force: true });
  }
});
