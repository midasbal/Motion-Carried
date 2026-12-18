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
  xdr,
} from "@stellar/stellar-sdk";
import { TransactionUnknown } from "../chain.js";
import { loadFixture, proposalFromFixture } from "../fixtures.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { type Approval, signEd25519 } from "./approvals.js";
import {
  prepareExecution,
  type ReadyToSubmit,
  RestoreNeeded,
  SubmissionRefused,
  submitExecution,
} from "./execute.js";
import { verifySmartProposal } from "./proposal.js";
import { expectedTransfers } from "./reconcile.js";

const payer = Keypair.random();
const { proposal } = proposalFromFixture("smart-ed25519.json");
const approvals = loadFixture<{ signatures: { publicKey: string; signature: string }[] }>(
  "smart-ed25519.json",
).signatures.map(
  (s): Approval => ({ kind: "ed25519", verifier: TESTNET_CONTRACTS.ed25519Verifier, ...s }),
);
void signEd25519;

interface Stub {
  sent: string[];
  server: rpc.Server;
}

/** A server that answers the few calls preparation and submission make. Responses are scripted per test. */
function stub(opts: {
  simulate: () => unknown;
  send?: () => unknown[];
  transaction?: () => unknown;
}): Stub {
  const sent: string[] = [];
  let sequence = 100;
  const replies = opts.send?.() ?? [];
  const server = {
    getLatestLedger: async () => ({ sequence: proposal.expiryLedger - 100 }),
    getAccount: async () => new Account(payer.publicKey(), String(sequence++)),
    simulateTransaction: async () => opts.simulate(),
    sendTransaction: async (tx: { hash(): Uint8Array }) => {
      sent.push(Buffer.from(tx.hash()).toString("hex"));
      return replies.shift();
    },
    getTransaction: async () => opts.transaction?.() ?? { status: "NOT_FOUND" },
  } as unknown as rpc.Server;
  return { sent, server };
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

async function ready(s: Stub): Promise<ReadyToSubmit> {
  return prepareExecution(s.server, proposal, approvals, { payer: payer.publicKey() });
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
    assert.ok(e instanceof RestoreNeeded);
    assert.match(e.message, /archived and must be restored first: contract code 0707/);
    assert.equal(e.restoreFee, "5555");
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

test("try again later is not accepted: the transaction is sent again, and refused after a few tries", async () => {
  const replies = () => [
    { status: "TRY_AGAIN_LATER" },
    { status: "TRY_AGAIN_LATER" },
    { status: "TRY_AGAIN_LATER" },
    { status: "TRY_AGAIN_LATER" },
    { status: "TRY_AGAIN_LATER" },
  ];
  const s = stub({ simulate: okSim, send: replies });
  const r = await ready(s);
  await assert.rejects(
    submitExecution(s.server, r, payer, undefined, { retryDelayMs: 1 }),
    SubmissionRefused,
  );
  assert.equal(s.sent.length, 5);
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
