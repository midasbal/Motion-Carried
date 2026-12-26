import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  type rpc,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { TransactionUnknown } from "../chain.js";
import { loadFixture, proposalFromFixture } from "../fixtures.js";
import { ArchivedEntryError } from "../rent/archived.js";
import { NetworkBusy, SubmissionRefused } from "../send.js";
import { keypairSigner } from "../signer.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import type { Approval } from "./approvals.js";
import {
  EXPIRY_MARGIN_LEDGERS,
  type PrepareOptions,
  prepareExecution,
  type ReadyToSubmit,
  submitExecution,
  submitSignedExecution,
} from "./execute.js";
import { verifySmartProposal } from "./proposal.js";
import { expectedTransfers, ReconciliationFailed } from "./reconcile.js";
import { PINNED_TESTNET_CONTRACTS } from "./registry.js";

const payer = Keypair.random();
const { proposal } = proposalFromFixture("smart-ed25519.json");
const approvals = loadFixture<{ signatures: { publicKey: string; signature: string }[] }>(
  "smart-ed25519.json",
).signatures.map(
  (s): Approval => ({ kind: "ed25519", verifier: TESTNET_CONTRACTS.ed25519Verifier, ...s }),
);

interface Stub {
  sent: string[];
  /** The hashes the program asked the node about. */
  asked: string[];
  server: rpc.Server;
}

/** A server that answers the few calls preparation and submission make. Responses are scripted per test. */
function stub(opts: {
  /** Ledgers left before the fixture's proposal expires (default 100). */
  ledgersLeft?: number;
  simulate: () => unknown;
  send?: () => unknown[];
  transaction?: () => unknown;
  /** A hash the node names in its answer to a send, instead of the one it was handed. */
  nodeNames?: string;
}): Stub {
  const sent: string[] = [];
  const asked: string[] = [];
  let sequence = 100;
  const replies = opts.send?.() ?? [];
  const server = {
    getLatestLedger: async () => ({ sequence: proposal.expiryLedger - (opts.ledgersLeft ?? 100) }),
    getAccount: async () => new Account(payer.publicKey(), String(sequence++)),
    simulateTransaction: async () => opts.simulate(),
    sendTransaction: async (tx: { hash(): Uint8Array }) => {
      const hash = Buffer.from(tx.hash()).toString("hex");
      sent.push(hash);
      const reply = replies.shift() as { hash?: string } | undefined;
      // The node names the transaction it was handed, unless a test makes it name another.
      return reply && "hash" in reply ? { ...reply, hash: opts.nodeNames ?? hash } : reply;
    },
    getTransaction: async (h: string) => {
      asked.push(h);
      return opts.transaction?.() ?? { status: "NOT_FOUND" };
    },
  } as unknown as rpc.Server;
  return { sent, asked, server };
}

/** The transfer events an honest token emits for the fixture's payout, shaped like a simulation's events. */
const honestEvents = (): unknown[] =>
  expectedTransfers(verifySmartProposal(proposal).contexts, proposal.account).map((t) => ({
    event: {
      type: { name: "contract" },
      contractId: { value: StrKey.decodeContract(t.token) },
      body: {
        value: {
          topics: [
            nativeToScVal("transfer", { type: "symbol" }),
            new Address(t.from).toScVal(),
            new Address(t.to).toScVal(),
          ],
          data: nativeToScVal(t.amount, { type: "i128" }),
        },
      },
      toXDR: () => new Uint8Array(40),
    },
  }));

const okSim = () => ({
  minResourceFee: "1000",
  events: honestEvents(),
  transactionData: new SorobanDataBuilder(),
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
});

/** What the chain would say each contract the fixture relies on runs: the pinned code. */
const pinnedHashes = (): Record<string, string> => ({
  [proposal.account]: proposal.wasmHash,
  ...Object.fromEntries(PINNED_TESTNET_CONTRACTS.map((c) => [c.address, c.wasmHash])),
});

async function ready(s: Stub, options: Partial<PrepareOptions> = {}): Promise<ReadyToSubmit> {
  return prepareExecution(s.server, proposal, approvals, {
    payer: payer.publicKey(),
    readWasmHashes: async () => pinnedHashes(),
    readRulePolicies: async () => [TESTNET_CONTRACTS.thresholdPolicy],
    ...options,
  });
}

test("an archived entry is named and priced instead of surfacing as an unexplained error", async () => {
  const archived = new SorobanDataBuilder().setFootprint(
    [],
    [
      xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 7) as never }),
      ),
    ],
  );
  const s = stub({
    simulate: () => ({
      ...okSim(),
      restorePreamble: { minResourceFee: "5555", transactionData: archived },
    }),
  });
  await assert.rejects(ready(s), (e: unknown) => {
    assert.ok(e instanceof ArchivedEntryError);
    assert.match(e.message, /archived and must be restored first: contract code 0707/);
    assert.equal(e.restoreFee, "5555");
    assert.equal(e.entries[0]?.kind, "contract-code");
    assert.equal(e.restoreCommand, `carried restore ${proposal.account} --key NAME`);
    assert.ok(e.message.includes(e.restoreCommand), "the message gives the exact command");
    return true;
  });
});

test("a stale sequence number gets one retry on a rebuilt transaction, with a new hash recorded", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [
      {
        status: "ERROR",
        errorResult: xdr.TransactionResult.fromXDR("AAAAAAAAAGT////7AAAAAA==", "base64"),
      },
      { status: "PENDING", hash: "aa" },
    ],
    transaction: () => ({ status: "SUCCESS", ledger: 5, resultMetaXdr: undefined }),
  });
  const r = await ready(s);
  const recorded: string[] = [];
  const out = await submitExecution(s.server, r, payer, (h) => void recorded.push(h), {
    pollIntervalMs: 1,
  });
  assert.equal(out.status, "SUCCESS");
  assert.equal(recorded.length, 2);
  assert.equal(new Set(s.sent).size, 2);
});

const noPause = { pause: async () => {} };

test("try again later is not accepted: the same signed transaction is sent again, and refused plainly after the last try", async () => {
  const replies = () => Array.from({ length: 5 }, () => ({ status: "TRY_AGAIN_LATER" }));
  const s = stub({ simulate: okSim, send: replies });
  const r = await ready(s);
  await assert.rejects(
    submitExecution(s.server, r, payer, undefined, { pacing: noPause }),
    (e: unknown) => {
      assert.ok(e instanceof NetworkBusy);
      assert.ok(e instanceof SubmissionRefused);
      assert.equal(e.tries, 5);
      assert.match(e.message, /network is busy and did not take it.*tried 5 times/);
      return true;
    },
  );
  assert.equal(s.sent.length, 5);
  assert.equal(new Set(s.sent).size, 1, "every try sends the same signed bytes");
});

test("a busy answer followed by an accepted one lands once, and the hash is recorded once", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [{ status: "TRY_AGAIN_LATER" }, { status: "PENDING", hash: "dd" }],
    transaction: () => ({ status: "SUCCESS", ledger: 6, resultMetaXdr: undefined }),
  });
  const recorded: string[] = [];
  const out = await submitExecution(s.server, await ready(s), payer, (h) => void recorded.push(h), {
    pacing: noPause,
    pollIntervalMs: 1,
  });
  assert.equal(out.status, "SUCCESS");
  assert.equal(s.sent.length, 2);
  assert.equal(recorded.length, 1);
});

test("a refusal other than try again later is not retried", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [
      {
        status: "ERROR",
        errorResult: xdr.TransactionResult.fromXDR("AAAAAAAAAGT////9AAAAAA==", "base64"),
      },
      { status: "PENDING", hash: "ee" },
    ],
  });
  await assert.rejects(
    submitExecution(s.server, await ready(s), payer, undefined, { pacing: noPause }),
    SubmissionRefused,
  );
  assert.equal(s.sent.length, 1);
});

test("an accepted transaction with no result in time is unknown, not a failure", async () => {
  const s = stub({ simulate: okSim, send: () => [{ status: "PENDING", hash: "bb" }] });
  const r = await ready(s);
  await assert.rejects(
    submitExecution(s.server, r, payer, undefined, { pollAttempts: 2, pollIntervalMs: 1 }),
    TransactionUnknown,
  );
});

test("submitting never changes the prepared transaction and refuses a key that is not its source", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [
      { status: "PENDING", hash: "cc" },
      { status: "PENDING", hash: "cc" },
    ],
    transaction: () => ({ status: "FAILED", ledger: 9 }),
  });
  const r = await ready(s);
  const before = r.transaction.toXDR();
  await submitExecution(s.server, r, payer, undefined, { pollIntervalMs: 1 });
  await submitExecution(s.server, r, payer, undefined, { pollIntervalMs: 1 });
  assert.equal(r.transaction.toXDR(), before);
  await assert.rejects(submitExecution(s.server, r, Keypair.random()), /not the account/);
});

test("execution is refused when a contract it relies on does not run the pinned code", async () => {
  const s = stub({ simulate: okSim });
  const refused = async (hashes: Record<string, string>, pattern: RegExp) =>
    assert.rejects(ready(s, { readWasmHashes: async () => hashes }), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, pattern);
      return true;
    });
  // The signature verifier now runs other code.
  await refused(
    { ...pinnedHashes(), [TESTNET_CONTRACTS.ed25519Verifier]: "ee".repeat(32) },
    /signature verifier .* now runs code/,
  );
  // The rule's policy now runs other code.
  await refused(
    { ...pinnedHashes(), [TESTNET_CONTRACTS.thresholdPolicy]: "ee".repeat(32) },
    /policy .* now runs code/,
  );
  // Nothing can be read: that is a refusal, not a pass.
  await refused({}, /could not be read from the network/);
  // The treasury itself was upgraded after the proposal was drafted.
  await assert.rejects(
    ready(s, {
      readWasmHashes: async () => ({
        ...pinnedHashes(),
        [proposal.account]: "6281ecdb2805f07891e261190609dc3768660a9eda4c6d7cf5518d4545ef7646",
      }),
    }),
    /does not operate it|upgraded/,
  );
  assert.equal(s.sent.length, 0, "nothing was sent");
  // A policy the product never reviewed is refused too.
  await assert.rejects(
    ready(s, { readRulePolicies: async () => [TESTNET_CONTRACTS.nativeAsset] }),
    /could not be read|not one this product has reviewed/,
  );
});

test("a proposal that is about to expire is refused before anything is signed or sent", async () => {
  const soon = stub({ simulate: okSim, ledgersLeft: EXPIRY_MARGIN_LEDGERS - 1 });
  await assert.rejects(
    ready(soon),
    /expire in 29 ledgers \(about 145 seconds\).*Draft the proposal again/,
  );
  assert.equal(soon.sent.length, 0);
  // With the margin left it goes through, and an expired proposal keeps its own sentence.
  await ready(stub({ simulate: okSim, ledgersLeft: EXPIRY_MARGIN_LEDGERS }));
  await assert.rejects(
    ready(stub({ simulate: okSim, ledgersLeft: 0 })),
    /The proposal has expired/,
  );
});

test("an enforcing simulation whose transfers differ from the decode is refused before anything is signed, and one that matches is not", async () => {
  const honest = honestEvents() as { event: { body: { value: { data: unknown } } } }[];
  const first = honest[0];
  assert.ok(first, "the fixture pays at least one transfer");
  const paid =
    expectedTransfers(verifySmartProposal(proposal).contexts, proposal.account)[0]?.amount ?? 0n;
  assert.ok(paid > 0n);
  const bigger = honest.map((e, i) => {
    if (i !== 0) return e;
    const data = nativeToScVal(paid + 1n, { type: "i128" });
    return { event: { ...e.event, body: { value: { ...e.event.body.value, data } } } };
  });
  const lying = stub({ simulate: () => ({ ...okSim(), events: bigger }) });
  await assert.rejects(ready(lying), ReconciliationFailed);
  assert.equal(lying.sent.length, 0);
  const missing = stub({ simulate: () => ({ ...okSim(), events: [] }) });
  await assert.rejects(ready(missing), ReconciliationFailed);
  await ready(stub({ simulate: okSim }));
});

/** The resources a prepared transaction asks the network for. */
const askedResources = (tx: { toEnvelope(): unknown }) =>
  new SorobanDataBuilder(
    (tx.toEnvelope() as { v1: { tx: { ext: { sorobanData: never } } } }).v1.tx.ext.sorobanData,
  ).build().resources;

test("the instruction, read and write budgets get the same margin as the fee, up to the network's caps", async () => {
  const sim = () => ({
    ...okSim(),
    transactionData: new SorobanDataBuilder().setResources(1_000_000, 10_000, 5_000),
  });
  const r = await ready(stub({ simulate: sim }));
  const asked = askedResources(r.transaction);
  assert.equal(asked.instructions, 1_200_000);
  assert.equal(asked.diskReadBytes, 12_000);
  assert.equal(asked.writeBytes, 6_000);
  // What was measured is what the cost reports.
  assert.equal(r.cost.instructions, 1_000_000);
  // Near the cap the budget stops at the cap and never drops below what was measured.
  const big = await ready(
    stub({
      simulate: () => ({
        ...okSim(),
        transactionData: new SorobanDataBuilder().setResources(99_000_000, 250_000, 5_000),
      }),
    }),
  );
  const bigAsked = askedResources(big.transaction);
  assert.equal(bigAsked.instructions, 100_000_000);
  assert.equal(bigAsked.diskReadBytes, 250_000);
});

test("a transaction signed elsewhere is sent exactly as pasted, and only when it is the prepared one signed by its source", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [{ status: "TRY_AGAIN_LATER" }, { status: "PENDING", hash: "ff" }],
    transaction: () => ({ status: "SUCCESS", ledger: 8, resultMetaXdr: undefined }),
  });
  const r = await ready(s);
  const signedBy = (key: Keypair): string => {
    const copy = TransactionBuilder.fromXDR(r.transaction.toXDR(), r.network.passphrase);
    copy.sign(key);
    return copy.toXDR();
  };
  const timing = { pacing: noPause, pollIntervalMs: 1 };
  const send = (text: string) =>
    submitSignedExecution(s.server, r.network, r.transaction, text, undefined, timing);
  await assert.rejects(send(r.transaction.toXDR()), /no valid signature/);
  await assert.rejects(send(signedBy(Keypair.random())), /no valid signature/);
  assert.equal(s.sent.length, 0, "nothing reached the network");
  const out = await send(signedBy(payer));
  assert.equal(out.status, "SUCCESS");
  assert.equal(s.sent.length, 2);
  assert.equal(new Set(s.sent).size, 1, "the busy answer was followed by the same transaction");
});

test("a stale sequence number in a transaction signed elsewhere is refused in words, never rebuilt", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [
      {
        status: "ERROR",
        errorResult: xdr.TransactionResult.fromXDR("AAAAAAAAAGT////7AAAAAA==", "base64"),
      },
    ],
  });
  const r = await ready(s);
  const copy = TransactionBuilder.fromXDR(r.transaction.toXDR(), r.network.passphrase);
  copy.sign(payer);
  await assert.rejects(
    submitSignedExecution(s.server, r.network, r.transaction, copy.toXDR(), undefined, {
      pacing: noPause,
    }),
    /sequence number moved after the transaction was exported.*export it again/,
  );
  assert.equal(s.sent.length, 1);
});

test("a signer callback pays like a key does: it signs the prepared transaction, which stays as it was", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [{ status: "PENDING", hash: "ab" }],
    transaction: () => ({ status: "SUCCESS", ledger: 3, resultMetaXdr: undefined }),
  });
  const r = await ready(s);
  const before = r.transaction.toXDR();
  const out = await submitExecution(s.server, r, keypairSigner(payer), undefined, {
    pollIntervalMs: 1,
  });
  assert.equal(out.status, "SUCCESS");
  assert.equal(r.transaction.toXDR(), before);
  await assert.rejects(
    submitExecution(s.server, r, keypairSigner(Keypair.random())),
    /not the account/,
  );
});

test("a node that answers under another hash is not followed: the hash this program computed is looked up and the send is not refused", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [{ status: "PENDING", hash: "aa" }],
    nodeNames: "ab".repeat(32),
    transaction: () => ({ status: "SUCCESS", ledger: 9, resultMetaXdr: undefined }),
  });
  const recorded: string[] = [];
  const out = await submitExecution(s.server, await ready(s), payer, (h) => void recorded.push(h), {
    pollIntervalMs: 1,
  });
  assert.equal(out.status, "SUCCESS");
  assert.equal(s.sent.length, 1, "sent once");
  assert.deepEqual(s.asked, [s.sent[0]], "only the hash this program computed was looked up");
  assert.deepEqual(recorded, [s.sent[0]]);
});

test("a node that answers under another hash and never shows the transaction leaves it unknown, not refused", async () => {
  const s = stub({
    simulate: okSim,
    send: () => [{ status: "PENDING", hash: "aa" }],
    nodeNames: "ab".repeat(32),
  });
  await assert.rejects(
    submitExecution(s.server, await ready(s), payer, undefined, {
      pollAttempts: 2,
      pollIntervalMs: 1,
    }),
    (e: unknown) => e instanceof TransactionUnknown && !(e instanceof SubmissionRefused),
  );
});
