import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { toHex } from "./bytes.js";
import { keypairSigner } from "./signer.js";
import {
  buildSorobanTransaction,
  declaredResourceOf,
  fitsPlainFee,
  isOversize,
  MAX_PLAIN_FEE,
  MAX_RESOURCE_FEE,
  prepareSorobanTransaction,
  sendSignedSoroban,
  sendSoroban,
  signSoroban,
} from "./soroban-send.js";

const passphrase = Networks.TESTNET;
const payer = Keypair.random();
const operation = Operation.extendFootprintTtl({ extendTo: 1000 });
const INCLUSION = 100n;
const dataWith = (resource: bigint) => new SorobanDataBuilder().setResourceFee(resource).build();
const build = (resource: bigint, inclusion = INCLUSION): Transaction =>
  buildSorobanTransaction({
    account: new Account(payer.publicKey(), "7"),
    passphrase,
    operation,
    data: dataWith(resource),
    inclusionFee: inclusion,
    timeoutSeconds: 0,
  });

test("a fee that fits the field is built exactly as the plain builder builds it, at the boundary and one under", () => {
  for (const resource of [MAX_PLAIN_FEE - INCLUSION - 1n, MAX_PLAIN_FEE - INCLUSION, 5_000_000n]) {
    const ours = build(resource);
    const plain = new TransactionBuilder(new Account(payer.publicKey(), "7"), {
      fee: INCLUSION.toString(),
      networkPassphrase: passphrase,
    })
      .addOperation(operation)
      .setSorobanData(dataWith(resource))
      .setTimeout(0)
      .build();
    assert.equal(ours.toXDR(), plain.toXDR(), `resource ${resource}`);
    assert.equal(isOversize(ours), false);
    assert.equal(BigInt(ours.fee), INCLUSION + resource);
  }
  assert.equal(BigInt(build(MAX_PLAIN_FEE - INCLUSION).fee), MAX_PLAIN_FEE);
});

test("one stroop over the field is built with the declared fee in its Soroban data and the bid alone in its fee", () => {
  const resource = MAX_PLAIN_FEE - INCLUSION + 1n;
  assert.equal(fitsPlainFee(INCLUSION, resource - 1n), true);
  assert.equal(fitsPlainFee(INCLUSION, resource), false);
  const big = build(resource);
  assert.equal(isOversize(big), true);
  assert.equal(BigInt(big.fee), INCLUSION);
  assert.equal(declaredResourceOf(big), resource);
  // It survives being written and read, and its sequence number is the account's next one.
  const again = TransactionBuilder.fromXDR(big.toXDR(), passphrase) as Transaction;
  assert.equal(declaredResourceOf(again), resource);
  assert.equal(again.sequence, "8");
  assert.equal(again.source, payer.publicKey());
  // The plain SDK builder refuses the same transaction.
  assert.throws(
    () =>
      new TransactionBuilder(new Account(payer.publicKey(), "7"), {
        fee: INCLUSION.toString(),
        networkPassphrase: passphrase,
      })
        .addOperation(operation)
        .setSorobanData(dataWith(resource))
        .setTimeout(0)
        .build(),
    /exceeds the maximum uint32/,
  );
});

function recorder(answers: readonly string[] = ["PENDING"]) {
  const sent: (Transaction | FeeBumpTransaction)[] = [];
  const server = {
    sendTransaction: async (tx: Transaction | FeeBumpTransaction) => {
      sent.push(tx);
      return {
        status: answers[Math.min(sent.length, answers.length) - 1],
        hash: toHex(tx.hash()),
      } as never;
    },
  };
  return { sent, server };
}
const instant = { pause: async () => {}, pausesMs: [1, 1, 1, 1] };

test("a fee that does not fit is sent in a fee-bump paid and signed by the same account, and one that fits is sent plain", async () => {
  const signer = keypairSigner(payer);
  const resource = MAX_PLAIN_FEE + 1_000_000_000n;
  const big = recorder();
  const out = await sendSoroban(big.server, signer, build(resource), passphrase, {
    pacing: instant,
  });
  assert.equal(out.wrapped, true);
  const bump = big.sent[0] as FeeBumpTransaction;
  assert.ok(bump instanceof FeeBumpTransaction);
  assert.equal(bump.feeSource, payer.publicKey());
  assert.equal(BigInt(bump.fee), 2n * INCLUSION + resource);
  assert.equal(declaredResourceOf(bump.innerTransaction), resource);
  assert.equal(bump.signatures.length, 1);
  assert.equal(bump.innerTransaction.signatures.length, 1);
  assert.equal(out.hash, toHex(bump.hash()));

  const small = recorder();
  const plain = await sendSoroban(small.server, signer, build(5_000_000n), passphrase, {
    pacing: instant,
  });
  assert.equal(plain.wrapped, false);
  assert.ok(small.sent[0] instanceof Transaction);
  assert.equal(small.sent[0]?.signatures.length, 1);
});

test("wrapping can be forced for a fee that fits, and busy answers send the same signed bytes again", async () => {
  const signer = keypairSigner(payer);
  const forced = recorder(["TRY_AGAIN_LATER", "TRY_AGAIN_LATER", "PENDING"]);
  const out = await sendSoroban(forced.server, signer, build(5_000_000n), passphrase, {
    forceWrap: true,
    pacing: instant,
  });
  assert.equal(out.wrapped, true);
  assert.equal(forced.sent.length, 3);
  assert.equal(new Set(forced.sent.map((t) => t.toXDR())).size, 1);
  const bump = forced.sent[0] as FeeBumpTransaction;
  assert.equal(BigInt(bump.fee), 2n * INCLUSION + 5_000_000n);
  // Any other answer is returned, not retried.
  const refused = recorder(["ERROR"]);
  const answer = await sendSoroban(refused.server, signer, build(5_000_000n), passphrase, {
    pacing: instant,
  });
  assert.equal(refused.sent.length, 1);
  assert.equal(answer.sent.status, "ERROR");
  // A key that is not the transaction's source is refused before anything is signed.
  await assert.rejects(
    sendSoroban(recorder().server, keypairSigner(Keypair.random()), build(5n), passphrase),
    /not the account this transaction was prepared for/,
  );
});

test("the preparation keeps the SDK's transaction when it fits and builds the wrapped one itself when it does not", async () => {
  const built = TransactionBuilder.fromXDR(build(5n).toXDR(), passphrase) as Transaction;
  const fits = await prepareSorobanTransaction(
    {
      prepareTransaction: async (t: Transaction) => t,
      simulateTransaction: async () => assert.fail("not simulated twice"),
    } as never,
    built,
  );
  assert.equal(fits.toXDR(), built.toXDR());
  const resource = MAX_PLAIN_FEE * 2n;
  const big = await prepareSorobanTransaction(
    {
      prepareTransaction: async () => {
        throw new Error(
          "Total fee (baseFee * operations + resourceFee) exceeds the maximum uint32 value (4294967295). Got 1.",
        );
      },
      simulateTransaction: async () => ({
        minResourceFee: resource.toString(),
        transactionData: new SorobanDataBuilder(dataWith(resource)),
        result: { auth: [] },
      }),
    } as never,
    built,
  );
  assert.equal(isOversize(big), true);
  assert.equal(declaredResourceOf(big), resource);
  assert.equal(BigInt(big.fee), BigInt(built.fee));
  // Another error is the caller's, untouched.
  await assert.rejects(
    prepareSorobanTransaction(
      {
        prepareTransaction: async () => {
          throw new Error("HostError: contract trapped");
        },
      } as never,
      built,
    ),
    /contract trapped/,
  );
});

test("a node that answers with another transaction's hash is not followed: the local hash is the one waited for, and the answer is not an error", async () => {
  const signer = keypairSigner(payer);
  const lying = {
    sendTransaction: async () => ({ status: "PENDING", hash: "ab".repeat(32) }) as never,
  };
  const sent = await sendSoroban(lying, signer, build(5_000_000n), passphrase, { pacing: instant });
  assert.match(sent.hash, /^[0-9a-f]{64}$/);
  assert.notEqual(sent.hash, "ab".repeat(32), "the hash waited for is the one computed here");
  assert.equal(sent.answeredWith, "ab".repeat(32));
  const honest = {
    sendTransaction: async (tx: Transaction | FeeBumpTransaction) =>
      ({ status: "PENDING", hash: toHex(tx.hash()) }) as never,
  };
  const out = await sendSoroban(honest, signer, build(5_000_000n), passphrase, { pacing: instant });
  assert.equal(out.sent.hash, out.hash);
});

test("the note of a transaction is asked for before it is sent, with the hash that is sent, and a note that cannot be written sends nothing", async () => {
  const signer = keypairSigner(payer);
  // At the moment the hook runs, the network has been sent nothing: the count is read at call time.
  const seen = recorder();
  const calls: { hash: string; sentThen: number }[] = [];
  const out = await sendSoroban(seen.server, signer, build(5_000_000n), passphrase, {
    pacing: instant,
    beforeSend: (hash) => {
      calls.push({ hash, sentThen: seen.sent.length });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.sentThen, 0, "nothing had gone out when the note was asked for");
  assert.equal(calls[0]?.hash, out.hash, "the note is of the hash that was sent");
  assert.equal(seen.sent.length, 1);

  // A note that takes time is waited for: the send does not start until it has finished.
  const slow = recorder();
  let writtenAt = -1;
  await sendSoroban(slow.server, signer, build(5_000_000n), passphrase, {
    pacing: instant,
    beforeSend: async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      writtenAt = slow.sent.length;
    },
  });
  assert.equal(writtenAt, 0, "the note finished before the send began");
  assert.equal(slow.sent.length, 1);

  // A note that cannot be written ends the call before anything leaves, wrapped or not, wallet signed or not.
  const unwritable = (): never => {
    throw new Error("the note could not be written");
  };
  for (const forceWrap of [false, true]) {
    const refused = recorder();
    await assert.rejects(
      sendSoroban(refused.server, signer, build(5_000_000n), passphrase, {
        pacing: instant,
        forceWrap,
        beforeSend: unwritable,
      }),
      /the note could not be written/,
    );
    assert.equal(refused.sent.length, 0, `forceWrap ${forceWrap}: nothing was sent`);
  }
  const wallet = recorder();
  const signed = (await signSoroban(signer, build(5_000_000n), passphrase)).signed as Transaction;
  await assert.rejects(
    sendSignedSoroban(wallet.server, signed, { pacing: instant, beforeSend: unwritable }),
    /the note could not be written/,
  );
  assert.equal(wallet.sent.length, 0);
  const ordered = recorder();
  const hooked: number[] = [];
  await sendSignedSoroban(ordered.server, signed, {
    pacing: instant,
    beforeSend: () => {
      hooked.push(ordered.sent.length);
    },
  });
  assert.deepEqual(hooked, [0]);
});

test("a resource fee above the stated ceiling is refused with a sentence, in the builder and in the preparation, and the ceiling itself is allowed", async () => {
  const built = TransactionBuilder.fromXDR(build(5n).toXDR(), passphrase) as Transaction;
  const above = MAX_RESOURCE_FEE + 1n;
  const sim = (resource: bigint) => ({
    prepareTransaction: async () => {
      throw new Error("exceeds the maximum uint32 value");
    },
    simulateTransaction: async () => ({
      minResourceFee: resource.toString(),
      transactionData: new SorobanDataBuilder(dataWith(resource)),
      result: { auth: [] },
    }),
  });
  await assert.rejects(
    prepareSorobanTransaction(sim(above) as never, built),
    /asks for a resource fee of 5000 XLM, above the 5000 XLM this app will ever declare/,
  );
  const atCeiling = await prepareSorobanTransaction(sim(MAX_RESOURCE_FEE) as never, built);
  assert.equal(declaredResourceOf(atCeiling), MAX_RESOURCE_FEE);
});
