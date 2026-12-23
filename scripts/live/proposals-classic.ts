import {
  type ApprovalData,
  addApprovalSession,
  addClassicSigner,
  applyRevalidation,
  type ClassicProposal,
  carriedFee,
  chooseInnerFee,
  classicPaymentOperations,
  createClassicProposal,
  createHorizon,
  draftOf,
  executeNextClassicChunk,
  INNER_FEE_CAP,
  inspectProposal,
  loadClassicAccount,
  MAX_BASE_FEE,
  mergeClassicSignatures,
  nextChunk,
  openProposal,
  PoolClient,
  type Proposal,
  readClassicState,
  removeClassicSigner,
  revalidateProposal,
  signAction,
  signClassic,
  signProposer,
  toHex,
  verifyProposal,
} from "@motion-carried/core";
import {
  Account,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { decodeEvidence } from "./checks.js";
import { startPool, stopPool } from "./localpool.js";
import { scratchDir } from "./scratch.js";
import { submitClassic } from "./submit.js";
import {
  describeError,
  explorer,
  finish,
  funded,
  network,
  observed,
  refusal,
  setup,
  step,
} from "./support.js";

/**
 * The same proposal model on a classic multisig account: payments in chunks on consecutive
 * sequence numbers, a proposal that dies when the sequence moves, and a signer who is removed
 * and added back while a proposal waits.
 */
const horizon = createHorizon(network);
const now = (): number => Math.floor(Date.now() / 1000);
const treasury = await funded();
const [keyB, keyC] = [Keypair.random(), Keypair.random()] as [Keypair, Keypair];
const payees = [await funded(), await funded()];
const account = treasury.publicKey();

const balanceOf = async (id: string): Promise<bigint> => {
  const native = (await horizon.loadAccount(id)).balances.find((b) => b.asset_type === "native");
  return BigInt((native?.balance ?? "0").replace(".", ""));
};

const sequence = async (): Promise<string> => (await loadClassicAccount(horizon, account)).sequence;

/** A transaction as Horizon records it. */
const recorded = async (hash: string) =>
  (await horizon.transactions().transaction(hash).call()) as unknown as {
    successful: boolean;
    ledger_attr: number;
    source_account_sequence: string;
  };

async function approve(p: Proposal, k: Keypair): Promise<Proposal> {
  const approvals: ApprovalData[] = p.chunks.map((c) => ({
    scheme: "classic",
    signature: signClassic(c.signable as ClassicProposal, k),
  }));
  return addApprovalSession(p, { signer: k.publicKey(), approvals }, { now: now() });
}

async function refresh(
  p: Proposal,
): Promise<{ p: Proposal; rv: ReturnType<typeof revalidateProposal> }> {
  const rv = revalidateProposal(p, await readClassicState(horizon, account, now()));
  return { p: applyRevalidation(p, rv, now()), rv };
}

async function runAll(p: Proposal): Promise<Proposal> {
  let q = p;
  while (nextChunk(q)) {
    q = await executeNextClassicChunk(
      q,
      { horizon, network },
      {
        onUpdate: (x) => {
          q = x;
        },
      },
    );
  }
  return q;
}

const payment = (to: string, amount: string) => classicPaymentOperations([{ to, amount }]);

await setup(
  "make the treasury a 2 of 3 classic multisig (its own key and two more, weight 1 each)",
  async () => {
    const info = await loadClassicAccount(horizon, account);
    const tx = new TransactionBuilder(new Account(account, info.sequence), {
      fee: "1000",
      networkPassphrase: network.passphrase,
    })
      .addOperation(addClassicSigner(keyB.publicKey(), 1))
      .addOperation(addClassicSigner(keyC.publicKey(), 1))
      .addOperation(
        Operation.setOptions({
          masterWeight: 1,
          lowThreshold: 1,
          medThreshold: 2,
          highThreshold: 2,
        }),
      )
      .setTimeout(120)
      .build();
    tx.sign(treasury);
    return explorer((await submitClassic(horizon, tx)).hash);
  },
);

let p!: Proposal;
/** The treasury's sequence number before the two-chunk proposal was made. */
let start = 0n;
await step(
  "one proposal, two chunks on consecutive sequence numbers, approved in one session each",
  async () => {
    const seq = await sequence();
    start = BigInt(seq);
    p = openProposal(
      createClassicProposal({
        account,
        creator: account,
        accountSequence: seq,
        groups: [
          payment(payees[0]?.publicKey() ?? "", "1.5"),
          payment(payees[1]?.publicKey() ?? "", "2"),
        ],
        networkPassphrase: network.passphrase,
        network: "testnet",
        now: now(),
        label: "two payments",
      }),
      now(),
    );
    verifyProposal(p);
    const numbers = p.chunks.map((c) => (c.signable as ClassicProposal).sequence);
    if (numbers.join() !== `${start + 1n},${start + 2n}`)
      throw new Error(`the chunks use sequence numbers ${numbers.join()} after ${start}`);
    p = await approve(p, treasury);
    const { p: one, rv } = await refresh(p);
    if (rv.ready) throw new Error("weight 1 of 2 must not be ready");
    p = await approve(one, keyC);
    const view = inspectProposal(p, await readClassicState(horizon, account, now()));
    const { p: ready } = await refresh(p);
    p = ready;
    if (p.status !== "ready") throw new Error(`status ${p.status}`);
    const sessions = p.approvals.map((r) => `${r.signer} ${r.chunk}`).sort();
    const expected = [treasury, keyC].flatMap((k) => [`${k.publicKey()} 0`, `${k.publicKey()} 1`]);
    if (sessions.join() !== expected.sort().join())
      throw new Error(`the approvals on record are ${sessions.join()}`);
    const first = decodeEvidence((view.chunks[0]?.decode.lines ?? []).map((l) => l.text));
    const second = decodeEvidence((view.chunks[1]?.decode.lines ?? []).map((l) => l.text));
    return `status ${p.status}; ${first} then ${second}; ${view.chunks[0]?.decode.warnings.length} warnings`;
  },
);

await step("the chunks run in order, each once, and the proposal ends executed", async () => {
  p = await runAll(p);
  if (p.status !== "executed") throw new Error(`status ${p.status}`);
  const [one, two] = [
    await recorded(p.chunks[0]?.txHash ?? ""),
    await recorded(p.chunks[1]?.txHash ?? ""),
  ];
  if (
    !one.successful ||
    !two.successful ||
    one.source_account_sequence !== `${start + 1n}` ||
    two.source_account_sequence !== `${start + 2n}` ||
    one.ledger_attr > two.ledger_attr
  )
    throw new Error("the chain does not show the two chunks in order");
  const end = BigInt(await sequence());
  if (end !== start + 2n) throw new Error(`the sequence number went from ${start} to ${end}`);
  return `${p.chunks.map((c) => explorer(c.txHash ?? "")).join(" and ")}; history ${p.history.map((h) => h.to).join(" > ")}`;
});

await step(
  "two proposals at the same sequence exclude each other: after one runs the other is invalidated",
  async () => {
    const seq = await sequence();
    const make = async (to: string, label: string): Promise<Proposal> => {
      let q = openProposal(
        createClassicProposal({
          account,
          creator: account,
          accountSequence: seq,
          groups: [payment(to, "1")],
          networkPassphrase: network.passphrase,
          network: "testnet",
          now: now(),
          label,
        }),
        now(),
      );
      q = await approve(q, treasury);
      q = await approve(q, keyC);
      return (await refresh(q)).p;
    };
    const first = await make(payees[0]?.publicKey() ?? "", "first");
    let second = await make(payees[1]?.publicKey() ?? "", "second");
    const done = await runAll(first);
    if (done.status !== "executed") throw new Error(`first is ${done.status}`);
    const { p: after, rv } = await refresh(second);
    second = after;
    if (second.status !== "invalidated" || !rv.invalid)
      throw new Error(`second is ${second.status}`);
    if (!rv.chunks[0]?.findings.some((f) => f.code === "sequence-moved"))
      throw new Error("the second was not invalidated for the used sequence number");
    const used = second.chunks[0]?.signable as ClassicProposal | undefined;
    if ((await sequence()) !== used?.sequence)
      throw new Error("the chain does not show the shared sequence number as used");
    return `${rv.chunks[0]?.findings[0]?.message} (status ${second.status})`;
  },
);

await refusal(
  "a classic proposal whose transaction already carries a signature is refused",
  async () => {
    const q = createClassicProposal({
      account,
      creator: account,
      accountSequence: await sequence(),
      groups: [payment(payees[0]?.publicKey() ?? "", "1")],
      networkPassphrase: network.passphrase,
      network: "testnet",
      now: now(),
    });
    const chunk = q.chunks[0]?.signable as ClassicProposal;
    const signed = TransactionBuilder.fromXDR(chunk.txXdr, network.passphrase) as Transaction;
    signed.sign(treasury);
    verifyProposal({
      ...q,
      chunks: q.chunks.map((c) => ({ ...c, signable: { ...chunk, txXdr: signed.toXDR() } })),
    });
  },
  /already carries signatures/,
);

await step(
  "a payment that lands and fails is final: the chunk is failed with its hash and the proposal ends",
  async () => {
    const make = async (to: string, label: string, seq?: string): Promise<Proposal> => {
      let q = openProposal(
        createClassicProposal({
          account,
          creator: account,
          accountSequence: seq ?? (await sequence()),
          groups: [payment(to, "1")],
          networkPassphrase: network.passphrase,
          network: "testnet",
          now: now(),
          label,
        }),
        now(),
      );
      q = await approve(q, treasury);
      q = await approve(q, keyC);
      return (await refresh(q)).p;
    };
    // A payment to an account that does not exist is included in a ledger and fails there.
    const doomed = await make(Keypair.random().publicKey(), "payment to nobody");
    let kept = doomed;
    let landed = "";
    try {
      await executeNextClassicChunk(
        doomed,
        { horizon, network },
        {
          onUpdate: (x) => {
            kept = x;
          },
        },
      );
    } catch (e) {
      landed = (e as Error).message;
    }
    if (!/included in a ledger and failed/.test(landed)) throw new Error(`unexpected: ${landed}`);
    const chunk = kept.chunks[0];
    if (chunk?.state !== "failed" || !chunk.txHash) throw new Error(`chunk is ${chunk?.state}`);
    if ((await recorded(chunk.txHash)).successful !== false)
      throw new Error("the chain does not record the transaction as failed");
    const ended = await refresh(kept);
    if (ended.p.status !== "invalidated")
      throw new Error(`a landed failure left the proposal ${ended.p.status}`);
    return `landed and failed: ${explorer(chunk.txHash)}; ${landed.slice(0, 140)} (proposal ${ended.p.status})`;
  },
);

await step(
  "a withdraw proof works once: a replay is refused and a withdrawn approval given again stays; cancelling a cancelled proposal again is refused",
  async () => {
    const dir = scratchDir("proofs");
    const pool = await startPool(dir.dir);
    try {
      const client = new PoolClient({ baseUrl: pool.url, chain: false });
      const q = openProposal(
        createClassicProposal({
          account,
          creator: account,
          accountSequence: await sequence(),
          groups: [payment(payees[0]?.publicKey() ?? "", "1")],
          networkPassphrase: network.passphrase,
          network: "testnet",
          now: now(),
          label: "proof replay",
        }),
        now(),
      );
      await client.create(draftOf(q), signProposer(q, treasury));
      const session = (k: Keypair) => ({
        signer: k.publicKey(),
        approvals: q.chunks.map((c) => ({
          scheme: "classic" as const,
          signature: signClassic(c.signable as ClassicProposal, k),
        })),
      });
      await client.postApprovals(q.id, session(keyC));
      const target = (at: number) => ({
        id: q.id,
        network: "testnet" as const,
        treasury: account,
        at,
      });
      const at = now();
      const proof = signAction("withdraw", target(at), keyC);
      await client.withdraw(q.id, keyC.publicKey(), proof, at);
      const holds = async (): Promise<boolean> =>
        (await client.fetch(q.id)).proposal.approvals.some((a) => a.signer === keyC.publicKey());
      if (await holds()) throw new Error("the withdraw did not remove the approval");
      await client.postApprovals(q.id, session(keyC));
      let replay = "";
      try {
        await client.withdraw(q.id, keyC.publicKey(), proof, at);
      } catch (e) {
        replay = (e as Error).message;
      }
      if (!/already used/.test(replay)) throw new Error(`the replay was not refused: ${replay}`);
      if (!(await holds())) throw new Error("the replayed proof removed the approval again");
      const cancelAt = now();
      const cancelProof = signAction("cancel", target(cancelAt), treasury);
      await client.cancel(q.id, cancelProof, cancelAt, "live check");
      // The pool keeps a cancelled proposal as invalidated, with the cancel in its history.
      const ended = (await client.fetch(q.id)).proposal;
      if (ended.status !== "invalidated" || ended.history.at(-1)?.code !== "cancelled")
        throw new Error(`after the cancel the proposal is ${ended.status}`);
      let second = "";
      try {
        await client.cancel(q.id, cancelProof, cancelAt);
      } catch (e) {
        second = (e as Error).message;
      }
      if (!/is invalidated, so there is nothing to cancel/.test(second))
        throw new Error(`the replayed cancel was not refused as such: ${second || "accepted"}`);
      const old = await fetch(`${pool.url}/v1/proposals/${q.id}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proof: cancelProof }),
      });
      const text = await old.text();
      if (old.status !== 400 || !/update your client/.test(text))
        throw new Error(`a proof without a time: ${old.status} ${text.slice(0, 120)}`);
      return `replayed withdraw: ${replay.slice(0, 80)}; replayed cancel: ${second.slice(0, 80)}; no time: ${old.status}`;
    } finally {
      await stopPool(pool);
      dir.remove();
    }
  },
);

await step(
  "a signer removed and added back by two governance proposals: the waiting proposal notices both",
  async () => {
    const seq = BigInt(await sequence());
    const group = (ops: ReturnType<typeof payment>) => [ops];
    const make = (
      accountSequence: string,
      ops: ReturnType<typeof payment>,
      label: string,
    ): Proposal =>
      openProposal(
        createClassicProposal({
          account,
          creator: account,
          accountSequence,
          groups: group(ops),
          networkPassphrase: network.passphrase,
          network: "testnet",
          now: now(),
          label,
        }),
        now(),
      );
    const remove = make(seq.toString(), [removeClassicSigner(keyB.publicKey())], "remove keyB");
    const add = make(
      (seq + 1n).toString(),
      [addClassicSigner(keyB.publicKey(), 1)],
      "add keyB back",
    );
    let waiting = make(
      (seq + 2n).toString(),
      payment(payees[0]?.publicKey() ?? "", "3"),
      "payment after the changes",
    );
    waiting = await approve(waiting, keyB);
    const decodeText = decodeEvidence(
      (
        inspectProposal(remove, await readClassicState(horizon, account, now())).chunks[0]?.decode
          .lines ?? []
      ).map((l) => l.text),
    );
    let r = await approve(await approve(remove, treasury), keyC);
    r = (await refresh(r)).p;
    r = await runAll(r);
    if (r.status !== "executed") throw new Error(`removal ended ${r.status}`);
    const afterRemoval = await refresh(waiting);
    waiting = afterRemoval.p;
    const gone = afterRemoval.rv.chunks[0]?.approvals.find((x) => x.signer === keyB.publicKey());
    if (!gone || gone.counts || gone.code !== "signer-removed")
      throw new Error(`keyB still counts: ${JSON.stringify(gone)}`);
    let a = await approve(await approve(add, treasury), keyC);
    a = (await refresh(a)).p;
    a = await runAll(a);
    if (a.status !== "executed") throw new Error(`re-adding ended ${a.status}`);
    const back = await refresh(waiting);
    waiting = back.p;
    const again = back.rv.chunks[0]?.approvals.find((x) => x.signer === keyB.publicKey());
    if (!again?.counts || !again.revived)
      throw new Error(`keyB not revived: ${JSON.stringify(again)}`);
    if (!back.rv.findings.some((f) => f.code === "approval-revived"))
      throw new Error("the proposal does not state the revival");
    waiting = await approve(waiting, treasury);
    waiting = (await refresh(waiting)).p;
    waiting = await runAll(waiting);
    if (waiting.status !== "executed") throw new Error(`payment ended ${waiting.status}`);
    return `decode of the removal: ${decodeText}; keyB stopped counting (${gone.message}) then counted again (${again.message}); payment ${explorer(waiting.chunks[0]?.txHash ?? "")}`;
  },
);
await step(
  "a classic payout carries a modest inner fee, and execute sends it inside a fee-bump paid by the executor's key, so the treasury loses only the payment",
  async () => {
    const executor = await funded();
    const chosen = await chooseInnerFee(horizon);
    const before = await balanceOf(account);
    let q = openProposal(
      createClassicProposal({
        account,
        creator: account,
        accountSequence: await sequence(),
        groups: [[...payment(payees[0]?.publicKey() as string, "2")]],
        networkPassphrase: network.passphrase,
        network: network.name,
        now: now(),
        baseFee: chosen.baseFee,
        label: "fee design",
      }),
      now(),
    );
    const chunk = q.chunks[0]?.signable as ClassicProposal;
    const carried = carriedFee(chunk.txXdr, network.passphrase);
    const perOp = Number(carried.total) / carried.operations;
    if (perOp !== Number(chosen.baseFee))
      throw new Error(
        `the carried fee is ${perOp} per operation, not the chosen ${chosen.baseFee}`,
      );
    if (perOp > INNER_FEE_CAP || perOp >= MAX_BASE_FEE / 10)
      throw new Error(`the carried fee ${perOp} is not modest`);
    q = await approve(await approve(q, treasury), keyC);
    q = (await refresh(q)).p;
    q = await executeNextClassicChunk(
      q,
      { horizon, network, feePayer: executor },
      {
        onUpdate: (x) => {
          q = x;
        },
      },
    );
    if (q.status !== "executed") throw new Error(`ended ${q.status}`);
    const hash = q.chunks[0]?.txHash ?? "";
    const tx = (await horizon.transactions().transaction(hash).call()) as unknown as {
      hash: string;
      fee_account: string;
      source_account: string;
      fee_charged: string;
      fee_bump_transaction?: { hash: string };
      inner_transaction?: { hash: string; max_fee: string };
    };
    if (!tx.fee_bump_transaction || !tx.inner_transaction)
      throw new Error("the transaction on the chain is not a fee-bump");
    if (tx.fee_account !== executor.publicKey())
      throw new Error(`the fee source is ${tx.fee_account}, not the executor`);
    if (tx.source_account !== account)
      throw new Error(`the inner source is ${tx.source_account}, not the treasury`);
    if (tx.inner_transaction.hash !== hash) throw new Error("the inner hash is not the signed one");
    if (BigInt(tx.inner_transaction.max_fee) !== carried.total)
      throw new Error(`the inner fee on chain is ${tx.inner_transaction.max_fee}`);
    const after = await balanceOf(account);
    if (before - after !== 20_000_000n)
      throw new Error(
        `the treasury balance fell by ${before - after} stroops, not only the payment`,
      );
    return `inner fee ${perOp} per operation (${chosen.basis}); fee-bump ${explorer(tx.hash)} paid by the executor (charged ${tx.fee_charged} stroops); treasury fell by exactly 2 XLM`;
  },
);

// Anyone who holds the signed pieces can send the chunk as signed, and the executor wraps the same
// transaction in a fee-bump. The two are sent together: which one the network takes first is not
// decided here, so the claim asserts only what must hold in either order.
await observed(
  "a chunk's signed transaction sent at its signed fee while the executor's fee-bump races it: the money moves once, the chunk settles or the refusal is named, nothing is paid twice",
  async () => {
    const executor = await funded();
    const to = payees[1]?.publicKey() as string;
    const chosen = await chooseInnerFee(horizon);
    let q = openProposal(
      createClassicProposal({
        account,
        creator: account,
        accountSequence: await sequence(),
        groups: [payment(to, "1")],
        networkPassphrase: network.passphrase,
        network: network.name,
        now: now(),
        baseFee: chosen.baseFee,
        label: "race",
      }),
      now(),
    );
    q = (await refresh(await approve(await approve(q, treasury), keyC))).p;
    const chunk = q.chunks[0]?.signable as ClassicProposal;
    const signatures = q.approvals.flatMap((a) =>
      a.data.scheme === "classic" ? [a.data.signature] : [],
    );
    const signed = mergeClassicSignatures(chunk, signatures);
    const [payeeBefore, treasuryBefore, seqBefore] = [
      await balanceOf(to),
      await balanceOf(account),
      BigInt(await sequence()),
    ];
    const [raw, bumped] = await Promise.all([
      horizon.submitTransaction(signed).then(
        () => "accepted",
        (e: unknown) => describeError(e),
      ),
      executeNextClassicChunk(
        q,
        { horizon, network, feePayer: executor },
        {
          onUpdate: (x) => {
            q = x;
          },
        },
      ).then(
        () => "executed",
        (e: unknown) => (e as Error).message,
      ),
    ]);
    const onChain = (await horizon
      .transactions()
      .transaction(toHex(signed.hash()))
      .call()) as unknown as {
      successful: boolean;
      fee_bump_transaction?: unknown;
    };
    const payeeGain = (await balanceOf(to)) - payeeBefore;
    const treasuryLoss = treasuryBefore - (await balanceOf(account));
    const seqMoved = BigInt(await sequence()) - seqBefore;
    if (!onChain.successful) throw new Error("the transaction on the chain did not succeed");
    if (payeeGain !== 10_000_000n)
      throw new Error(`the payee received ${payeeGain} stroops, not 1 XLM once`);
    if (seqMoved !== 1n) throw new Error(`the sequence number moved by ${seqMoved}, not once`);
    const fee = BigInt(signed.fee);
    if (treasuryLoss !== 10_000_000n && treasuryLoss !== 10_000_000n + fee)
      throw new Error(`the treasury lost ${treasuryLoss} stroops: paid twice`);
    const settled = q.chunks[0]?.state === "executed";
    const named =
      /^(The network refused the transaction before it entered a ledger|The transaction was included in a ledger|Submission got no answer|The chain shows something else)/.test(
        bumped,
      );
    if (bumped === "executed" ? !settled : !named)
      throw new Error(`the run neither settled the chunk nor named a refusal: ${bumped}`);
    const order = onChain.fee_bump_transaction
      ? "the executor's fee-bump landed first"
      : "the transaction as signed landed first";
    return `${order}; the executor's run: ${bumped === "executed" ? "chunk executed" : bumped}; the signed copy: ${raw}; the payee received 1 XLM once, the sequence moved once, the treasury lost ${treasuryLoss} stroops (the payment${treasuryLoss === 10_000_000n ? " only" : " and the signed fee"}); ${explorer(toHex(signed.hash()))}`;
  },
);
finish("classic proposals");
