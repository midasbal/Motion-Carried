import assert from "node:assert/strict";
import { test } from "node:test";
import { type Horizon, Keypair, xdr } from "@stellar/stellar-sdk";
import { signClassic } from "../classic/proposal.js";
import { TESTNET } from "../network.js";
import { createClassicPayout } from "./create.js";
import { applyRevalidation, beginChunk, openProposal } from "./lifecycle.js";
import { addApprovalSession, type Proposal } from "./model.js";
import { revalidateProposal } from "./revalidate.js";
import {
  classifyClassicSubmitError,
  DEFAULT_LOOKUP,
  executeNextClassicChunk,
  reconcileClassicChunk,
} from "./run.js";

const NOW = 1_800_000_000;
const noWait = { attempts: 3, pauseMs: 0, pause: async () => undefined };

/** A classic payout both of its signers approved, ready to run on a treasury at sequence 100. */
async function ready(): Promise<{ p: Proposal; treasury: Keypair; signers: Keypair[] }> {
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
  const account = {
    id: treasury.publicKey(),
    sequence: "100",
    signers: signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
    thresholds: { low: 1, medium: 2, high: 2 },
  };
  p = applyRevalidation(p, revalidateProposal(p, { now: NOW, account }), NOW);
  return { p, treasury, signers };
}

const notFound = () => Object.assign(new Error("not found"), { response: { status: 404 } });

interface Chain {
  /** What Horizon says when the chunk's hash is asked for: a record, or nothing yet. */
  onChain?: (hash: string) => object | undefined;
  /** The account's sequence number now. */
  sequence?: string;
  submit?: () => Promise<{ ledger: number }>;
  looked?: string[];
}

function horizonOf(treasury: Keypair, signers: Keypair[], chain: Chain): Horizon.Server {
  return {
    loadAccount: async () => ({
      accountId: () => treasury.publicKey(),
      sequenceNumber: () => chain.sequence ?? "100",
      signers: signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
    }),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          chain.looked?.push(hash);
          const found = chain.onChain?.(hash);
          if (!found) throw notFound();
          return found;
        },
      }),
    }),
    submitTransaction: async () => (chain.submit ? chain.submit() : { ledger: 11 }),
    feeStats: async () => ({ fee_charged: { p90: "100" } }),
  } as unknown as Horizon.Server;
}

const refusal = (codes: object) =>
  Object.assign(new Error("Request failed with status code 400"), {
    response: { status: 400, data: { extras: { result_codes: codes } } },
  });

/** The result XDR of a fee-bump whose inner transaction was included and failed on its payment. */
function innerFailedXdr(): string {
  const bad = xdr.OperationResult.opInner(
    xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded()),
  );
  const inner = new xdr.InnerTransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.InnerTransactionResultResult.txFailed([bad]),
    ext: xdr.InnerTransactionResultExt.v0(),
  });
  return new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("300"),
    result: xdr.TransactionResultResult.txFeeBumpInnerFailed(
      new xdr.InnerTransactionResultPair({ transactionHash: Buffer.alloc(32), result: inner }),
    ),
    ext: xdr.TransactionResultExt.v0(),
  }).toXDR("base64");
}

const run = async (p: Proposal, treasury: Keypair, signers: Keypair[], chain: Chain) => {
  const states: Proposal[] = [];
  const feePayer = Keypair.random();
  try {
    const out = await executeNextClassicChunk(
      p,
      { horizon: horizonOf(treasury, signers, chain), network: TESTNET, feePayer },
      { now: () => NOW + 10, lookup: noWait, onUpdate: (q) => void states.push(q) },
    );
    return { out, states };
  } catch (error) {
    return { error: error as Error, states };
  }
};

const hashOf = (p: Proposal): string =>
  (p.chunks[0] as { signable: { txHash: string } }).signable.txHash;

test("a fee-bump answer is told by the inner transaction's code: failed in a ledger, or refused before one", () => {
  const body = (inner: string, operations?: string[]) => ({
    response: {
      data: {
        extras: {
          result_codes: {
            transaction: "tx_fee_bump_inner_failed",
            inner_transaction: inner,
            ...(operations ? { operations } : {}),
          },
        },
      },
    },
  });
  const failed = classifyClassicSubmitError(body("tx_failed", ["op_underfunded"]));
  assert.equal(failed.kind, "landed-failed");
  assert.equal(failed.reason, "tx_fee_bump_inner_failed, inner tx_failed (op_underfunded)");
  for (const inner of ["tx_bad_seq", "tx_too_late", "tx_too_early", "tx_bad_auth"]) {
    const refused = classifyClassicSubmitError(body(inner));
    assert.equal(refused.kind, "rejected", inner);
    assert.equal(refused.code, inner);
  }
  const plain = (code: string) => ({
    response: { data: { extras: { result_codes: { transaction: code } } } },
  });
  assert.equal(classifyClassicSubmitError(plain("tx_failed")).kind, "landed-failed");
  assert.equal(classifyClassicSubmitError(plain("tx_bad_seq")).kind, "rejected");
  assert.equal(classifyClassicSubmitError(plain("tx_insufficient_fee")).kind, "rejected");
  assert.equal(classifyClassicSubmitError(new Error("socket hang up")).kind, "no-answer");
  assert.equal(
    classifyClassicSubmitError(plain("tx_fee_bump_inner_failed")).kind,
    "no-answer",
    "without the inner code nothing can be told",
  );
});

test("a fee-bump whose inner transaction failed in a ledger is failed, with the inner result code, never success", async () => {
  const { p, treasury, signers } = await ready();
  const r = await run(p, treasury, signers, {
    submit: async () => {
      throw refusal({
        transaction: "tx_fee_bump_inner_failed",
        inner_transaction: "tx_failed",
        operations: ["op_underfunded"],
      });
    },
  });
  assert.match(r.error?.message ?? "", /inner tx_failed \(op_underfunded\)/);
  assert.match(r.error?.message ?? "", /cannot be sent again/);
  const last = r.states.at(-1);
  assert.equal(last?.chunks[0]?.state, "failed");
  assert.match(last?.chunks[0]?.failure ?? "", /Landed and failed: .*inner tx_failed/);
});

test("an inner bad sequence number with this very transaction on the chain settles it from the chain, not as failed", async () => {
  const { p, treasury, signers } = await ready();
  const hash = hashOf(p);
  const r = await run(p, treasury, signers, {
    submit: async () => {
      throw refusal({ transaction: "tx_fee_bump_inner_failed", inner_transaction: "tx_bad_seq" });
    },
    onChain: (h) => (h === hash ? { hash, successful: true, ledger_attr: 12 } : undefined),
  });
  assert.equal(r.error, undefined, "another operator ran it: the chunk is simply executed");
  assert.equal(r.out?.chunks[0]?.state, "executed");
  assert.equal(r.out?.chunks[0]?.ledger, 12);
});

test("an inner bad sequence number with nothing on the chain is refused, says what the number means and releases the chunk", async () => {
  const { p, treasury, signers } = await ready();
  const looked: string[] = [];
  const r = await run(p, treasury, signers, {
    looked,
    submit: async () => {
      throw refusal({ transaction: "tx_fee_bump_inner_failed", inner_transaction: "tx_bad_seq" });
    },
  });
  assert.match(r.error?.message ?? "", /used by another transaction/);
  assert.match(r.error?.message ?? "", /carried slots/);
  assert.doesNotMatch(r.error?.message ?? "", /can be sent again/);
  assert.equal(r.states.at(-1)?.chunks[0]?.state, "pending");
  assert.equal(looked.length, 1, "a refusal is looked up once, not waited for");
});

test("a refusal for a fee below the market says to run again with a higher fee", async () => {
  const { p, treasury, signers } = await ready();
  const r = await run(p, treasury, signers, {
    submit: async () => {
      throw refusal({ transaction: "tx_insufficient_fee" });
    },
  });
  assert.match(r.error?.message ?? "", /higher --fee/);
  assert.equal(r.states.at(-1)?.chunks[0]?.state, "pending");
});

test("a lost answer is looked up a bounded number of times, then reported as unknown with the hash and left sent", async () => {
  const { p, treasury, signers } = await ready();
  const looked: string[] = [];
  const r = await run(p, treasury, signers, {
    looked,
    submit: async () => {
      throw new Error("timeout of 60000ms exceeded");
    },
  });
  assert.equal(looked.length, noWait.attempts);
  assert.match(r.error?.message ?? "", /outcome is unknown/);
  assert.ok((r.error?.message ?? "").includes(hashOf(p)));
  assert.equal(r.states.at(-1)?.chunks[0]?.state, "submitted");
});

test("a lost answer for a transaction that did land is found on the chain and settled as executed", async () => {
  const { p, treasury, signers } = await ready();
  const hash = hashOf(p);
  let asked = 0;
  const r = await run(p, treasury, signers, {
    submit: async () => {
      throw new Error("timeout of 60000ms exceeded");
    },
    onChain: (h) =>
      h === hash && ++asked >= 2 ? { hash, successful: true, ledger_attr: 14 } : undefined,
  });
  assert.equal(r.error, undefined);
  assert.equal(r.out?.chunks[0]?.state, "executed");
  assert.equal(asked, 2, "it stopped looking once the chain showed it");
});

test("a lost answer for a transaction that landed and failed is failed with the result code from the chain", async () => {
  const { p, treasury, signers } = await ready();
  const hash = hashOf(p);
  const r = await run(p, treasury, signers, {
    submit: async () => {
      throw new Error("timeout of 60000ms exceeded");
    },
    onChain: (h) =>
      h === hash
        ? {
            hash: "f".repeat(64),
            inner_transaction: { hash },
            successful: false,
            result_xdr: innerFailedXdr(),
          }
        : undefined,
  });
  assert.match(
    r.error?.message ?? "",
    /tx_fee_bump_inner_failed, inner tx_failed \(payment_underfunded\)/,
  );
  assert.equal(r.states.at(-1)?.chunks[0]?.state, "failed");
});

test("a chunk stuck as sent is settled from the chain when it landed, and is released to be sent again when it never did", async () => {
  const { p, treasury, signers } = await ready();
  const hash = hashOf(p);
  const sent = beginChunk(p, 0, { txHash: hash, at: NOW, validUntil: NOW + 100_000 });
  const horizon = (chain: Chain) => horizonOf(treasury, signers, chain);

  const landed = await reconcileClassicChunk(
    horizon({
      onChain: (h) => (h === hash ? { hash, successful: true, ledger_attr: 9 } : undefined),
    }),
    TESTNET,
    sent,
    0,
    NOW + 10,
    noWait,
  );
  assert.equal(landed.outcome, "executed");

  const failed = await reconcileClassicChunk(
    horizon({
      onChain: (h) =>
        h === hash
          ? { hash, successful: false, result_xdr: innerFailedXdr(), inner_transaction: { hash } }
          : undefined,
    }),
    TESTNET,
    sent,
    0,
    NOW + 10,
    noWait,
  );
  assert.equal(failed.outcome, "failed");
  assert.match(failed.proposal.chunks[0]?.failure ?? "", /payment_underfunded/);

  const never = await reconcileClassicChunk(
    horizon({ sequence: "100" }),
    TESTNET,
    sent,
    0,
    NOW + 10,
    noWait,
  );
  assert.equal(
    never.outcome,
    "released",
    "the account has not reached the sequence number: send the same transaction again",
  );
  assert.equal(never.proposal.chunks[0]?.state, "pending");
  assert.match(never.detail ?? "", new RegExp(hash));

  const taken = await reconcileClassicChunk(
    horizon({ sequence: "101" }),
    TESTNET,
    sent,
    0,
    NOW + 10,
    noWait,
  );
  assert.equal(
    taken.outcome,
    "unknown",
    "the number is used and the transaction is not there: nothing is guessed",
  );
  assert.equal(taken.proposal.chunks[0]?.state, "submitted");
  assert.ok((taken.detail ?? "").includes(hash));
});

test("the default look-up is bounded", () => {
  assert.ok(DEFAULT_LOOKUP.attempts * DEFAULT_LOOKUP.pauseMs <= 20_000);
});
