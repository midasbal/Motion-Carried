import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type FeeBumpTransaction,
  type Horizon,
  Keypair,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { signClassic } from "../classic/proposal.js";
import { TESTNET } from "../network.js";
import { ExecutionRefused } from "../refused.js";
import { keypairSigner } from "../signer.js";
import { createClassicPayout } from "./create.js";
import { applyRevalidation, beginChunk, openProposal } from "./lifecycle.js";
import { addApprovalSession, type Proposal } from "./model.js";
import { finishClassicExecution, prepareClassicExecution } from "./paste.js";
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
  submit?: (tx: { toXDR(): string }) => Promise<{ ledger: number; hash?: string }>;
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
    submitTransaction: async (tx: { toXDR(): string }) =>
      chain.submit ? chain.submit(tx) : { ledger: 11 },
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
      {
        now: () => NOW + 10,
        lookup: noWait,
        sendPacing: { pause: async () => undefined },
        onUpdate: (q) => void states.push(q),
      },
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

test("an answer under another hash than the one sent settles nothing: the chain is asked about the chunk's own hash", async () => {
  const { p, treasury, signers } = await ready();
  const looked: string[] = [];
  const r = await run(p, treasury, signers, {
    submit: async () => ({ ledger: 11, hash: "ab".repeat(32) }),
    looked,
  });
  assert.ok(r.error, "nothing is concluded from that answer");
  assert.ok(looked.includes(hashOf(p)), "the chunk's own hash was looked up");
  assert.notEqual(r.states.at(-1)?.chunks[0]?.state, "executed");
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

const busy = () =>
  Object.assign(new Error("Request failed with status code 503"), {
    response: {
      status: 503,
      data: { type: "https://stellar.org/horizon-errors/server_over_capacity" },
    },
  });

test("a busy answer was not accepted: the same signed fee-bump is sent again and lands once", async () => {
  const { p, treasury, signers } = await ready();
  const sent: string[] = [];
  const r = await run(p, treasury, signers, {
    submit: async (tx) => {
      sent.push(tx.toXDR());
      if (sent.length < 3) throw busy();
      return { ledger: 15 };
    },
  });
  assert.equal(r.error, undefined);
  assert.equal(r.out?.chunks[0]?.state, "executed");
  assert.equal(r.out?.chunks[0]?.ledger, 15);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 1, "the same signed bytes every time");
});

test("a busy answer on every try releases the chunk and says plainly that nothing was sent", async () => {
  const { p, treasury, signers } = await ready();
  let tries = 0;
  const r = await run(p, treasury, signers, {
    submit: async () => {
      tries++;
      throw busy();
    },
  });
  assert.equal(tries, 5);
  assert.match(r.error?.message ?? "", /network is busy and did not take it.*tried 5 times/);
  assert.equal(r.states.at(-1)?.chunks[0]?.state, "pending");
});

test("a timeout is not a busy answer: it is tried once and the chain decides, as before", async () => {
  const { p, treasury, signers } = await ready();
  let tries = 0;
  const r = await run(p, treasury, signers, {
    submit: async () => {
      tries++;
      throw Object.assign(new Error("timeout"), {
        response: { status: 504, data: { type: "https://stellar.org/horizon-errors/timeout" } },
      });
    },
  });
  assert.equal(tries, 1);
  assert.match(r.error?.message ?? "", /outcome is unknown/);
  assert.equal(r.states.at(-1)?.chunks[0]?.state, "submitted");
});

// ---------------------------------------------------------------- the paste path

/** The fee payer's own account, so the check before exporting finds it funded. */
const withPayer = (horizon: Horizon.Server, payer: Keypair, funded = true): Horizon.Server =>
  ({
    ...horizon,
    loadAccount: async (id: string) => {
      if (id !== payer.publicKey())
        return (horizon as never as { loadAccount(i: string): unknown }).loadAccount(id);
      if (!funded) throw notFound();
      return {
        id,
        balances: [{ asset_type: "native", balance: "100.0000000" }],
        signers: [{ key: id, weight: 1, type: "ed25519_public_key" }],
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        subentry_count: 0,
      };
    },
  }) as unknown as Horizon.Server;

const bumpSignedBy = (xdrText: string, key: Keypair): string => {
  const bump = TransactionBuilder.fromXDR(xdrText, TESTNET.passphrase) as FeeBumpTransaction;
  bump.sign(key);
  return bump.toXDR();
};

const pasteRun = (horizon: Horizon.Server) => ({ horizon, network: TESTNET });
const pasteOpts = {
  now: () => NOW + 10,
  lookup: noWait,
  sendPacing: { pause: async () => undefined },
};

test("the transaction can be exported, signed anywhere and pasted back: it is sent once, as pasted", async () => {
  const { p, treasury, signers } = await ready();
  const payer = Keypair.random();
  const sent: string[] = [];
  const horizon = withPayer(
    horizonOf(treasury, signers, {
      submit: async (tx) => {
        sent.push(tx.toXDR());
        return { ledger: 21 };
      },
    }),
    payer,
  );
  const prepared = await prepareClassicExecution(
    p,
    pasteRun(horizon),
    payer.publicKey(),
    pasteOpts,
  );
  assert.equal(prepared.feeSource, payer.publicKey());
  assert.equal(prepared.innerHash, hashOf(p));
  assert.equal(prepared.chunk, 0);
  assert.ok(BigInt(prepared.bid) >= 200n);
  const signed = bumpSignedBy(prepared.unsignedFeeBumpXdr, payer);
  const done = await finishClassicExecution(p, prepared, signed, pasteRun(horizon), pasteOpts);
  assert.equal(done.chunks[0]?.state, "executed");
  assert.equal(done.chunks[0]?.ledger, 21);
  assert.deepEqual(sent, [signed]);
});

test("pasted text that is not exactly the exported fee-bump signed by its payer is refused and nothing is sent", async () => {
  const { p, treasury, signers } = await ready();
  const payer = Keypair.random();
  let calls = 0;
  const horizon = withPayer(
    horizonOf(treasury, signers, {
      submit: async () => {
        calls++;
        return { ledger: 1 };
      },
    }),
    payer,
  );
  const prepared = await prepareClassicExecution(
    p,
    pasteRun(horizon),
    payer.publicKey(),
    pasteOpts,
  );
  const other = await prepareClassicExecution(
    p,
    { ...pasteRun(horizon), baseFee: "5000" },
    payer.publicKey(),
    pasteOpts,
  );
  const finish = (text: string) =>
    finishClassicExecution(p, prepared, text, pasteRun(horizon), pasteOpts);
  await assert.rejects(finish("not xdr"), /not a transaction envelope/);
  await assert.rejects(finish(prepared.unsignedFeeBumpXdr), /no valid signature/);
  await assert.rejects(
    finish(bumpSignedBy(prepared.unsignedFeeBumpXdr, Keypair.random())),
    /no valid signature/,
  );
  await assert.rejects(
    finish(bumpSignedBy(other.unsignedFeeBumpXdr, payer)),
    /not the transaction that was exported/,
  );
  assert.equal(calls, 0);
});

test("a chunk that cannot run any more is refused when the signed text arrives, not sent", async () => {
  const { p, treasury, signers } = await ready();
  const payer = Keypair.random();
  const ok = withPayer(horizonOf(treasury, signers, {}), payer);
  const prepared = await prepareClassicExecution(p, pasteRun(ok), payer.publicKey(), pasteOpts);
  let calls = 0;
  const moved = withPayer(
    horizonOf(treasury, signers, {
      sequence: "101",
      submit: async () => {
        calls++;
        return { ledger: 1 };
      },
    }),
    payer,
  );
  await assert.rejects(
    finishClassicExecution(
      p,
      prepared,
      bumpSignedBy(prepared.unsignedFeeBumpXdr, payer),
      pasteRun(moved),
      pasteOpts,
    ),
    /./,
  );
  assert.equal(calls, 0);
});

test("an account that is missing is refused before anything is exported", async () => {
  const { p, treasury, signers } = await ready();
  const payer = Keypair.random();
  const horizon = withPayer(horizonOf(treasury, signers, {}), payer, false);
  await assert.rejects(
    prepareClassicExecution(p, pasteRun(horizon), payer.publicKey(), pasteOpts),
    (e: unknown) =>
      e instanceof ExecutionRefused && /has no account on the testnet/.test(e.message),
  );
});

test("a fee payer that is a signer callback signs the bump, and a callback that signs something else is refused", async () => {
  const { p, treasury, signers } = await ready();
  const payer = Keypair.random();
  const horizon = horizonOf(treasury, signers, {});
  const feePayer = keypairSigner(payer);
  const out = await executeNextClassicChunk(p, { horizon, network: TESTNET, feePayer }, pasteOpts);
  assert.equal(out.chunks[0]?.state, "executed");
  const liar = {
    publicKey: payer.publicKey(),
    sign: async (xdrText: string) =>
      bumpSignedBy(
        xdrText.replace(/./, (c) => c),
        Keypair.random(),
      ),
  };
  await assert.rejects(
    executeNextClassicChunk(p, { horizon, network: TESTNET, feePayer: liar }, pasteOpts),
    ExecutionRefused,
  );
});
