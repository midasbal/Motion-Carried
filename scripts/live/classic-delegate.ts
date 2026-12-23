import {
  type Approval,
  address,
  TESTNET_CONTRACTS as C,
  createHorizon,
  delegatedSigner,
  deploySmartAccount,
  draftSmartProposal,
  draftTransferPayout,
  ed25519Signer,
  i128,
  loadClassicAccount,
  type PolicyInstall,
  prepareExecution,
  type SmartProposal,
  setupSafeTreasury,
  signDelegatedAsClassic,
  signEd25519,
  submitExecution,
  thresholdParams,
  verifyApproval,
} from "@motion-carried/core";
import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { CLASSIC_WEIGHT_REFUSED, roundTrip } from "./checks.js";
import { submitClassic } from "./submit.js";
import {
  explorer,
  finish,
  funded,
  network,
  observed,
  refusal,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * A classic multisig account used as ONE delegated signer of a smart treasury from the
 * safe template. Its own signers and thresholds decide whether its approval counts, so
 * one key of a 2-of-3 is refused and two keys are accepted on chain.
 */
const horizon = createHorizon(network);

/** A classic account with master weight 0, three signers of weight 1 and the given thresholds. */
async function classicAccount(
  thresholds: { low: number; med: number; high: number },
  members: readonly Keypair[],
): Promise<{ id: string; tx: string }> {
  const master = await funded();
  const info = await loadClassicAccount(horizon, master.publicKey());
  const b = new TransactionBuilder(new Account(master.publicKey(), info.sequence), {
    fee: "1000",
    networkPassphrase: network.passphrase,
  });
  for (const m of members) {
    b.addOperation(
      Operation.setOptions({ signer: { ed25519PublicKey: m.publicKey(), weight: 1 } }),
    );
  }
  b.addOperation(
    Operation.setOptions({
      masterWeight: 0,
      lowThreshold: thresholds.low,
      medThreshold: thresholds.med,
      highThreshold: thresholds.high,
    }),
  );
  const tx = b.setTimeout(120).build();
  tx.sign(master);
  const res = await submitClassic(horizon, tx);
  return { id: master.publicKey(), tx: explorer(res.hash) };
}

const funder = await funded("standard");
const payee = await funded();
const members = [Keypair.random(), Keypair.random(), Keypair.random()];
const keyA = Keypair.random();
const keyB = Keypair.random();

let classic = "";
await setup(
  "classic 2-of-3 account (master weight 0, three signers of weight 1, thresholds 2)",
  async () => {
    const c = await classicAccount({ low: 2, med: 2, high: 2 }, members);
    classic = c.id;
    return `${classic} ${c.tx}`;
  },
);
if (!classic) finish("classic delegate");

const classicApproval = (p: SmartProposal, keys: readonly Keypair[]): Promise<Approval> =>
  signDelegatedAsClassic(roundTrip(p), classic, keys);
const edApprovals = (p: SmartProposal): Approval[] =>
  [keyA, keyB].map((k) => signEd25519(roundTrip(p), k, C.ed25519Verifier));

// The setup transactions need every signer (governance is 3 of 3 for three signers).
const setupApprover = async (p: SmartProposal): Promise<Approval[]> => [
  await classicApproval(p, [members[0] as Keypair, members[1] as Keypair]),
  ...edApprovals(p),
];

let account = "";
let payoutRuleId = -1;
await setup(
  "set up a treasury from the safe template: signers are the classic account and two Ed25519 keys",
  async () => {
    const r = await setupSafeTreasury(server, network, {
      template: {
        signers: [
          delegatedSigner(classic),
          ed25519Signer(C.ed25519Verifier, keyA.rawPublicKey()),
          ed25519Signer(C.ed25519Verifier, keyB.rawPublicKey()),
        ],
        tokens: [{ contract: C.nativeAsset, label: "XLM", limit: 200n * XLM }],
      },
      deployer: funder,
      approve: setupApprover,
      onStep: (s) => console.log(`     ${s.step}${s.txHash ? ` ${explorer(s.txHash)}` : ""}`),
    });
    account = r.account;
    payoutRuleId = (r.rules.find((x) => x.name === "payout XLM") as { id: number }).id;
    return `${account}, ${r.steps.length} steps`;
  },
);
if (!account) finish("classic delegate");

await setup("fund the treasury with 50 XLM", async () =>
  explorer(await sendNative(funder, account, 50n * XLM)),
);

let proposal: SmartProposal | undefined;
await setup("draft a 5 XLM payout under the payout rule (2 of 3 approvals)", async () => {
  const d = await draftTransferPayout(server, network, {
    account,
    token: C.nativeAsset,
    line: { to: payee.publicKey(), amount: 5n * XLM },
    payoutRuleId,
    sourceAccount: funder.publicKey(),
  });
  proposal = roundTrip(d.proposal);
  return `rule ${payoutRuleId}, expires at ledger ${proposal.expiryLedger}`;
});
if (!proposal) finish("classic delegate");
const p = proposal as SmartProposal;
const edA = edApprovals(p)[0] as Approval;

const oneKey = await classicApproval(p, [members[0] as Keypair]);
const twoKeys = await classicApproval(p, [members[0] as Keypair, members[2] as Keypair]);

let info: Awaited<ReturnType<typeof loadClassicAccount>> | undefined;
await setup("read the classic account from Horizon, as a pool would", async () => {
  info = await loadClassicAccount(horizon, classic);
  return `${info.signers.length} signers, thresholds ${JSON.stringify(info.thresholds)}`;
});

await step(
  "verifyApproval with the account record: one key is below the threshold, two keys pass",
  async () => {
    const opts = { classicAccount: info };
    const one = await verifyApproval(p, oneKey, opts);
    const two = await verifyApproval(p, twoKeys, opts);
    const bare = await verifyApproval(p, oneKey);
    if (
      one.valid ||
      !/weight of 1, below the medium threshold of 2\b/.test(one.reason ?? "") ||
      !two.valid ||
      !bare.valid
    ) {
      throw new Error(
        `unexpected: one ${JSON.stringify(one)}, two ${JSON.stringify(two)}, without record ${JSON.stringify(bare)}`,
      );
    }
    for (const a of edApprovals(p)) {
      if (!(await verifyApproval(p, a, opts)).valid) throw new Error("an Ed25519 approval failed");
    }
    return `one key refused ("${one.reason}"), two keys valid, signatures check without the record too`;
  },
);

await refusal(
  "the payout with ONE classic key plus one Ed25519 signer is refused by the enforcing simulation",
  () => prepareExecution(server, p, [oneKey, edA], { payer: funder.publicKey() }),
  CLASSIC_WEIGHT_REFUSED,
);

await step(
  "the payout with TWO classic keys plus one Ed25519 signer executes on chain",
  async () => {
    const ready = await prepareExecution(server, p, [twoKeys, edA], { payer: funder.publicKey() });
    const out = await submitExecution(server, ready, funder);
    if (out.status !== "SUCCESS") throw new Error(`transaction ${out.hash} failed`);
    return `${explorer(out.hash)} ledger ${out.ledger}`;
  },
);

// Which classic threshold does the host apply? A second account with thresholds low 1, medium 2,
// high 3: one key (weight 1) passes only if low applies, two keys pass only if medium (or low)
// applies, and would fail if high applied.
const probeMembers = [Keypair.random(), Keypair.random(), Keypair.random()];
let probeClassic = "";
await setup("threshold probe: classic account with low 1, medium 2, high 3", async () => {
  const c = await classicAccount({ low: 1, med: 2, high: 3 }, probeMembers);
  probeClassic = c.id;
  return `${probeClassic} ${c.tx}`;
});
let probeAccount = "";
const threshold1: PolicyInstall[] = [{ policy: C.thresholdPolicy, params: thresholdParams(1) }];
if (probeClassic) {
  await setup("threshold probe: a treasury whose only signer is that account", async () => {
    const d = await deploySmartAccount(server, network, funder, {
      wasmHash: C.accountWasmHash,
      signers: [delegatedSigner(probeClassic)],
      policies: threshold1,
    });
    probeAccount = d.account;
    await sendNative(funder, probeAccount, 20n * XLM);
    return `${probeAccount} ${explorer(d.outcome.hash)}`;
  });
}
if (probeAccount) {
  const draft = await draftSmartProposal(server, network, {
    account: probeAccount,
    call: {
      contract: C.nativeAsset,
      function: "transfer",
      args: [address(probeAccount), address(payee.publicKey()), i128(1n * XLM)],
    },
    ruleIds: 0,
    sourceAccount: funder.publicKey(),
  });
  const q = roundTrip(draft.proposal);
  const sign = (keys: readonly Keypair[]) =>
    signDelegatedAsClassic(roundTrip(q), probeClassic, keys);
  await refusal(
    "one key of weight 1 is refused, so the LOW threshold (1) is not what applies",
    async () =>
      prepareExecution(server, q, [await sign([probeMembers[0] as Keypair])], {
        payer: funder.publicKey(),
      }),
    CLASSIC_WEIGHT_REFUSED,
  );
  await step(
    "two keys (weight 2) are accepted, so the HIGH threshold (3) is not what applies; with the claim before, MEDIUM (2) does",
    async () => {
      const t = (await loadClassicAccount(horizon, probeClassic)).thresholds;
      if (t.low !== 1 || t.medium !== 2 || t.high !== 3)
        throw new Error(`the account's thresholds are ${JSON.stringify(t)}, not 1, 2, 3`);
      const ready = await prepareExecution(
        server,
        q,
        [await sign([probeMembers[0] as Keypair, probeMembers[1] as Keypair])],
        { payer: funder.publicKey() },
      );
      const out = await submitExecution(server, ready, funder);
      if (out.status !== "SUCCESS") throw new Error(`transaction ${out.hash} failed`);
      return `${explorer(out.hash)} ledger ${out.ledger}`;
    },
  );
  // A key that is not a signer of the account, next to enough valid ones: what does the host do?
  const draft2 = await draftSmartProposal(server, network, {
    account: probeAccount,
    call: {
      contract: C.nativeAsset,
      function: "transfer",
      args: [address(probeAccount), address(payee.publicKey()), i128(1n * XLM)],
    },
    ruleIds: 0,
    sourceAccount: funder.publicKey(),
  });
  const q2 = roundTrip(draft2.proposal);
  await observed(
    "two valid keys plus one key that is not a signer of the account: what the host does with it",
    async () => {
      const stranger = Keypair.random();
      const approval = await signDelegatedAsClassic(roundTrip(q2), probeClassic, [
        probeMembers[0] as Keypair,
        probeMembers[1] as Keypair,
        stranger,
      ]);
      const probeInfo = await loadClassicAccount(horizon, probeClassic);
      const lib = await verifyApproval(q2, approval, { classicAccount: probeInfo });
      try {
        const ready = await prepareExecution(server, q2, [approval], { payer: funder.publicKey() });
        const out = await submitExecution(server, ready, funder);
        return `the host accepted it (${explorer(out.hash)}); the library says: ${lib.valid ? "valid" : lib.reason}`;
      } catch (e) {
        return `the host refused it (${(e as Error).message.split("\n")[0]}); the library says: ${lib.valid ? "valid" : lib.reason}`;
      }
    },
  );
}

finish("live classic delegate");
