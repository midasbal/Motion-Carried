import {
  type Approval,
  address,
  addressCredentials,
  buildClassicProposal,
  TESTNET_CONTRACTS as C,
  checkClassicThreshold,
  createHorizon,
  crossCheckDigest,
  delegatedSigner,
  deploySmartAccount,
  digestFingerprint,
  draftSmartProposal,
  ed25519Signer,
  feeBump,
  i128,
  loadClassicAccount,
  mergeClassicSignatures,
  nonceConsumed,
  type PolicyInstall,
  parseAccountEntry,
  prepareExecution,
  type SmartProposal,
  signClassic,
  signDelegated,
  signEd25519,
  submitExecution,
  thresholdParams,
  verifyClassicSignature,
  verifySmartProposal,
} from "@motion-carried/core";
import { Account, Asset, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { NONCE_USED_REFUSED, roundTrip, THRESHOLD_REFUSED } from "./checks.js";
import { submitClassic } from "./submit.js";
import {
  explorer,
  finish,
  funded,
  network,
  refusal,
  sendNative,
  server,
  setup,
  skip,
  step,
  XLM,
} from "./support.js";

/**
 * The claims of one scenario, by title. Each is recorded whether or not the scenario got that far
 * (a deployment that failed leaves the rest as SKIP with the reason), so the number of a claim in
 * the table is the same in every run.
 */
const smartClaims = (label: string) => ({
  digest: `${label}: draft the proposal and cross-check the digest with the account's own auth_digest`,
  one: `${label}: one signature is refused with a plain reason`,
  two: `${label}: two of three signers approve, enforcing simulation, submit`,
  replay: `${label}: the same approvals cannot be replayed`,
});
const classicClaims = (label: string) => ({
  verify: `${label}: signatures verify; one is not enough, two reach the threshold`,
  refused: `${label}: the network refuses a single signature`,
  fee: `${label}: submit with two signatures through a fee-bump paid by a separate account, and the chain shows the fee-bump and who paid`,
});

const skipAll = (titles: readonly string[], reason: string): void => {
  for (const t of titles) skip(t, reason);
};

const threshold2: PolicyInstall[] = [{ policy: C.thresholdPolicy, params: thresholdParams(2) }];

async function smartScenario(
  label: string,
  signers: { kind: "ed25519" | "delegated"; key: Keypair }[],
  funder: Keypair,
  payee: Keypair,
): Promise<void> {
  const refs = signers.map((s) =>
    s.kind === "ed25519"
      ? ed25519Signer(C.ed25519Verifier, s.key.rawPublicKey())
      : delegatedSigner(s.key.publicKey()),
  );
  let account = "";
  await setup(`${label}: deploy a 2-of-3 account from the mapped code`, async () => {
    const d = await deploySmartAccount(server, network, funder, {
      wasmHash: C.accountWasmHash,
      signers: refs,
      policies: threshold2,
    });
    account = d.account;
    return `${account} ${explorer(d.outcome.hash)}`;
  });
  const claims = smartClaims(label);
  if (!account)
    return skipAll(Object.values(claims), "the account could not be deployed (see the setup line)");
  await setup(
    `${label}: fund the account with 20 XLM`,
    async () => `${explorer(await sendNative(funder, account, 20n * XLM))}`,
  );

  let proposal: SmartProposal | undefined;
  await step(
    claims.digest,
    async () => {
      const draft = await draftSmartProposal(server, network, {
        account,
        call: {
          contract: C.nativeAsset,
          function: "transfer",
          args: [address(account), address(payee.publicKey()), i128(2n * XLM)],
        },
        ruleIds: 0,
        sourceAccount: funder.publicKey(),
      });
      proposal = roundTrip(draft.proposal);
      const v = verifySmartProposal(proposal);
      const check = await crossCheckDigest(server, network.passphrase, {
        account,
        ruleIds: proposal.ruleIds,
        signaturePayload: v.payload,
        sourceAccount: funder.publicKey(),
      });
      // Compared here: the digest the signers are asked to sign against the account's own answer.
      if (check.onChain !== proposal.digest)
        throw new Error(`digest mismatch: proposal ${proposal.digest}, account ${check.onChain}`);
      return `digest ${digestFingerprint(proposal.digest)} equals the account's own digest`;
    },
    { retry: "read-only" },
  );
  if (!proposal)
    return skipAll(
      [claims.one, claims.two, claims.replay],
      "the proposal could not be drafted (see the claim above)",
    );
  const p = proposal as SmartProposal;

  const sign = async (i: number): Promise<Approval> => {
    const s = signers[i];
    if (!s) throw new Error("no such signer");
    // Each signer works from the public proposal only, as a separate party would.
    const copy = roundTrip(p);
    return s.kind === "ed25519"
      ? signEd25519(copy, s.key, C.ed25519Verifier)
      : signDelegated(copy, s.key);
  };

  await refusal(
    claims.one,
    async () => prepareExecution(server, p, [await sign(0)], { payer: funder.publicKey() }),
    THRESHOLD_REFUSED,
    { retry: "read-only" },
  );

  await step(claims.two, async () => {
    const approvals = [await sign(0), await sign(2)];
    const ready = await prepareExecution(server, p, approvals, { payer: funder.publicKey() });
    const out = await submitExecution(server, ready, funder);
    if (out.status !== "SUCCESS") throw new Error(`transaction ${out.hash} failed`);
    return `${explorer(out.hash)} ledger ${out.ledger}, ${ready.cost.instructions} instructions`;
  });

  await refusal(
    claims.replay,
    async () => {
      // The chain itself has to hold the authorization as used before the replay is tried.
      const nonce = addressCredentials(parseAccountEntry(p))?.nonce.toString();
      if (nonce === undefined || !(await nonceConsumed(server, account, nonce)))
        throw new Error("the chain does not record the authorization of this proposal");
      const ready = await prepareExecution(server, p, [await sign(0), await sign(2)], {
        payer: funder.publicKey(),
      });
      return submitExecution(server, ready, funder);
    },
    NONCE_USED_REFUSED,
  );
}

async function classicScenario(funder: Keypair, payee: Keypair): Promise<void> {
  const label = "classic 2-of-3";
  const horizon = createHorizon(network);
  const master = await funded();
  const members = [Keypair.random(), Keypair.random(), Keypair.random()];
  await setup(
    `${label}: configure the account (master weight 0, three signers of weight 1, thresholds 2)`,
    async () => {
      const info = await loadClassicAccount(horizon, master.publicKey());
      const b = new TransactionBuilder(new Account(master.publicKey(), info.sequence), {
        fee: "1000",
        networkPassphrase: network.passphrase,
      });
      for (const m of members)
        b.addOperation(
          Operation.setOptions({ signer: { ed25519PublicKey: m.publicKey(), weight: 1 } }),
        );
      b.addOperation(
        Operation.setOptions({
          masterWeight: 0,
          lowThreshold: 2,
          medThreshold: 2,
          highThreshold: 2,
        }),
      );
      const tx = b.setTimeout(120).build();
      tx.sign(master);
      const res = await submitClassic(horizon, tx);
      return explorer(res.hash);
    },
  );
  let proposal: ReturnType<typeof buildClassicProposal> | undefined;
  await setup(`${label}: propose a payment with an expiry`, async () => {
    const info = await loadClassicAccount(horizon, master.publicKey());
    proposal = roundTrip(
      buildClassicProposal({
        account: master.publicKey(),
        accountSequence: info.sequence,
        operations: [
          Operation.payment({
            destination: payee.publicKey(),
            asset: Asset.native(),
            amount: "3",
          }),
        ],
        networkPassphrase: network.passphrase,
      }),
    );
    return `sequence ${proposal.sequence}, hash ${proposal.txHash.slice(0, 16)}, valid until ${new Date(proposal.maxTime * 1000).toISOString()}`;
  });
  const claims = classicClaims(label);
  if (!proposal)
    return skipAll(Object.values(claims), "the proposal could not be made (see the setup line)");
  const p = proposal;
  const sigs = [
    signClassic(roundTrip(p), members[0] as Keypair),
    signClassic(roundTrip(p), members[2] as Keypair),
  ];
  await step(claims.verify, async () => {
    const info = await loadClassicAccount(horizon, master.publicKey());
    const verify = (key: string, sig: Uint8Array) =>
      verifyClassicSignature(p, { publicKey: key, signature: Buffer.from(sig).toString("hex") });
    const one = checkClassicThreshold(
      mergeClassicSignatures(p, [sigs[0] as (typeof sigs)[number]]),
      info,
      verify,
    );
    const two = checkClassicThreshold(mergeClassicSignatures(p, sigs), info, verify);
    // Each signature is verified here, and the weights and threshold are the chain's own.
    const hash = TransactionBuilder.fromXDR(p.txXdr, network.passphrase).hash();
    for (const [i, s] of [members[0], members[2]].entries()) {
      const signature = Buffer.from(sigs[i]?.signature ?? "", "hex");
      if (sigs[i]?.publicKey !== s?.publicKey() || !s?.verify(hash, signature))
        throw new Error("a signature does not verify against the transaction hash");
    }
    const weight = (k: Keypair | undefined): number =>
      info.signers.find((x) => x.key === k?.publicKey())?.weight ?? 0;
    const single = weight(members[0]);
    const both = single + weight(members[2]);
    const needed = info.thresholds.medium;
    if (single !== 1 || both !== 2 || needed !== 2)
      throw new Error(`the chain has weights ${single} and ${both}, threshold ${needed}`);
    if (one.met || !two.met || one.collected !== single || two.collected !== both)
      throw new Error(
        `threshold check wrong: one ${one.collected}/${one.required}, two ${two.collected}/${two.required}`,
      );
    return `1 of ${one.required} refused, ${two.collected} of ${two.required} met`;
  });
  await refusal(
    claims.refused,
    async () => {
      await submitClassic(horizon, mergeClassicSignatures(p, [sigs[0] as (typeof sigs)[number]]));
    },
    /tx_bad_auth\b/,
  );
  await step(claims.fee, async () => {
    const inner = mergeClassicSignatures(p, sigs);
    const res = await submitClassic(horizon, feeBump(inner, funder, "2000", network.passphrase));
    const onChain = (await horizon.transactions().transaction(res.hash).call()) as unknown as {
      fee_account: string;
      fee_bump_transaction?: { hash: string };
    };
    if (!onChain.fee_bump_transaction)
      throw new Error("the transaction on the chain is not a fee-bump");
    if (onChain.fee_account !== funder.publicKey())
      throw new Error(`the fee was paid by ${onChain.fee_account}, not the separate account`);
    return `${explorer(res.hash)} ledger ${res.ledger}`;
  });
}

const funder = await funded("standard");
const payee = await funded();
const e = [Keypair.random(), Keypair.random(), Keypair.random()];
const d = [await funded(), await funded(), await funded()];

await smartScenario(
  "external Ed25519",
  e.map((key) => ({ kind: "ed25519" as const, key })),
  funder,
  payee,
);
await smartScenario(
  "delegated G",
  d.map((key) => ({ kind: "delegated" as const, key })),
  funder,
  payee,
);
await classicScenario(funder, payee);
finish("live transfers");
