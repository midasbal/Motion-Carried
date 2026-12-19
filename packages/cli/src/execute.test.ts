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
  TESTNET,
} from "@motion-carried/core";
import type { Horizon } from "@stellar/stellar-sdk";
import { Keypair } from "@stellar/stellar-sdk";
import { execute } from "./commands/execute.js";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";
import { saveKey } from "./keystore.js";
import { loadSent, saveSent, syncSent } from "./sent.js";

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
  options: { expect: p.id.slice(0, 12), "skip-preflight": true, "state-dir": dir } as Record<
    string,
    string | boolean
  >,
});

test("M28: a transaction noted before a crash is settled from the chain on the next execute and is not sent again", async () => {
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

test("M28: a noted transaction that can still land stops the run before anything is sent", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  try {
    const chunk = p.chunks[0]?.signable as { txHash: string };
    const sent = beginChunk(p, 0, { txHash: chunk.txHash, at: NOW, validUntil: NOW + 100_000 });
    saveSent(dir, sentRecordOf(sent, 0) as never);
    const submitted: string[] = [];
    const out = io();
    const ctx = makeContext(
      { pool: "http://pool.test" },
      out.io,
      {},
      {
        now: () => NOW + 10,
        client: () => clientFor(p, []),
        horizon: () => horizonFor(treasury, signers, "100", undefined, submitted),
      },
    );
    await assert.rejects(execute.run(args(p, dir) as never, ctx), /Nothing was sent/);
    assert.deepEqual(submitted, []);
    assert.equal(
      loadSent(dir, "testnet", p.id).records.length,
      1,
      "the note stays for the next run",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M28: the note is written before the transaction is sent and removed after it settles", async () => {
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
    syncSent(dir, { chunks: [], id: "a".repeat(64), network: "testnet" } as never);
    assert.deepEqual(loadSent(dir, "testnet", "b".repeat(64)), { records: [], unreadable: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L3: --fee-payer sends the chunk inside a fee bump paid by that key, and records the chunk's own hash", async () => {
  const { p, treasury, signers } = await readyProposal();
  const dir = mkdtempSync(join(tmpdir(), "carried-sent-"));
  const keys = mkdtempSync(join(tmpdir(), "carried-keys-"));
  try {
    const payer = Keypair.random();
    await saveKey(keys, "fees", payer, "a long enough passphrase", NOW);
    const sentTx: { feeSource?: string; innerHash?: string }[] = [];
    const base = horizonFor(treasury, signers, "100", undefined, []);
    const horizon = {
      loadAccount: base.loadAccount.bind(base),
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
    await assert.rejects(execute.run(b as never, ctx), /needs --fee-payer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keys, { recursive: true, force: true });
  }
});
