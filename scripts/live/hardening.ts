import {
  address,
  buildClassicProposal,
  buildSorobanTransaction,
  TESTNET_CONTRACTS as C,
  checkClassicThreshold,
  createHorizon,
  deploySmartAccount,
  draftSmartProposal,
  ed25519Signer,
  freshAccount,
  i128,
  invokeAsSource,
  keypairSigner,
  loadClassicAccount,
  mergeClassicSignatures,
  nonceConsumed,
  operationCategory,
  policiesMap,
  prepareExecution,
  readAccountRules,
  scopeScVal,
  sendSoroban,
  signClassic,
  signerScVal,
  spendingLimitParams,
  submitExecution,
  TESTNET_POLICIES,
  thresholdParams,
  vec,
  verifyClassicSignature,
  voidVal,
  waitForTransaction,
  xdrString,
} from "@motion-carried/core";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { submitClassic } from "./submit.js";
import {
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  observed,
  sendNative,
  server,
  setup,
  XLM,
} from "./support.js";

/**
 * Three questions the hardening work depends on, answered on testnet with throwaway
 * accounts: does the host accept a transaction that carries a valid but unused
 * authorization entry; does a low-threshold bumpSequence revoke an approved classic
 * payment; and does a token `approve` pass under a limited or an unlimited rule.
 */
const horizon = createHorizon(network);

// ---------------------------------------------------------------- an unused entry
await observed(
  "unused entry: what the host does with a transaction that carries a valid but unused authorization entry",
  async () => {
    const payer = await funded();
    const victim = Keypair.random();
    const nonce = 424242424242n;
    const latest = (await server.getLatestLedger()).sequence;
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: new Address(victim.publicKey()).toScAddress(),
          nonce: xdr.Int64.fromString(nonce.toString()),
          signatureExpirationLedger: latest + 1000,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(C.nativeAsset).toScAddress(),
            functionName: "transfer",
            args: [address(victim.publicKey()), address(payer.publicKey()), i128(1n)],
          }),
        ),
        subInvocations: [],
      }),
    });
    const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(C.nativeAsset).toScAddress(),
        functionName: "balance",
        args: [address(payer.publicKey())],
      }),
    );
    const operation = Operation.invokeHostFunction({ func, auth: [entry] });
    const probe = (account: Account) =>
      new TransactionBuilder(account, { fee: "10000000", networkPassphrase: network.passphrase })
        .addOperation(operation)
        .setTimeout(120)
        .build();
    const sim = await server.simulateTransaction(
      probe(await freshAccount(server, payer.publicKey())),
      undefined,
      "enforce",
    );
    if ("error" in sim) return `RESULT simulation refused: ${sim.error}`;
    const tx = buildSorobanTransaction({
      account: await freshAccount(server, payer.publicKey()),
      passphrase: network.passphrase,
      operation,
      data: sim.transactionData.setResourceFee(BigInt(sim.minResourceFee) * 2n).build(),
      inclusionFee: 100_000n,
      timeoutSeconds: 120,
    });
    const { sent } = await sendSoroban(server, keypairSigner(payer), tx, network.passphrase);
    if (sent.status === "ERROR")
      return `RESULT submission refused: ${sent.errorResult?.toXDR("base64")}`;
    const out = await waitForTransaction(server, sent.hash);
    const consumed = await nonceConsumed(server, victim.publicKey(), nonce);
    return `RESULT transaction ${out.status}, nonce consumed: ${consumed}, ${explorer(out.hash)}`;
  },
);

// ---------------------------------------------------------------- bumpSequence
await observed(
  "sequence bump: whether a low-threshold bumpSequence revokes an approved classic payment",
  async () => {
    const master = await funded();
    const payee = await funded();
    const members = [Keypair.random(), Keypair.random(), Keypair.random()];
    const info0 = await loadClassicAccount(horizon, master.publicKey());
    const setup = new TransactionBuilder(new Account(master.publicKey(), info0.sequence), {
      fee: "1000",
      networkPassphrase: network.passphrase,
    });
    for (const m of members)
      setup.addOperation(
        Operation.setOptions({ signer: { ed25519PublicKey: m.publicKey(), weight: 1 } }),
      );
    setup.addOperation(
      Operation.setOptions({ masterWeight: 0, lowThreshold: 1, medThreshold: 2, highThreshold: 2 }),
    );
    const stx = setup.setTimeout(120).build();
    stx.sign(master);
    await submitClassic(horizon, stx);

    const info = await loadClassicAccount(horizon, master.publicKey());
    const payment = buildClassicProposal({
      account: master.publicKey(),
      accountSequence: info.sequence,
      operations: [
        Operation.payment({ destination: payee.publicKey(), asset: Asset.native(), amount: "3" }),
      ],
      networkPassphrase: network.passphrase,
    });
    const sigs = [
      signClassic(payment, members[0] as Keypair),
      signClassic(payment, members[1] as Keypair),
    ];
    const verify = (key: string, sig: Uint8Array) =>
      verifyClassicSignature(payment, {
        publicKey: key,
        signature: Buffer.from(sig).toString("hex"),
      });
    const ready = checkClassicThreshold(mergeClassicSignatures(payment, sigs), info, verify);
    if (!ready.met) throw new Error("the payment did not reach its threshold");

    // The revoking transaction: bumpSequence, one signature, same sequence number as the payment.
    const bump = buildClassicProposal({
      account: master.publicKey(),
      accountSequence: info.sequence,
      operations: [Operation.bumpSequence({ bumpTo: "0" })],
      networkPassphrase: network.passphrase,
    });
    const category = operationCategory(Operation.bumpSequence({ bumpTo: "0" }));
    const one = mergeClassicSignatures(bump, [signClassic(bump, members[2] as Keypair)]);
    const bumpResult = await submitClassic(horizon, one);

    let after = "accepted";
    try {
      await submitClassic(horizon, mergeClassicSignatures(payment, sigs));
    } catch (e) {
      after = e instanceof Error ? e.message : String(e);
    }
    return `RESULT bumpSequence category ${category} (low=${info.thresholds.low}, medium=${info.thresholds.medium}); one signer submitted it ${explorer(bumpResult.hash)}; the approved payment afterwards: ${after}`;
  },
);

// ---------------------------------------------------------------- approve under a limit
let treasury = "";
const ids = { default: 0, limited: -1, unlimited: -1 };
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const signers = keys.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey()));
const approve = (n: number) => ed25519Approver(keys, C.ed25519Verifier, n);
const funder = await funded("medium");
const spender = await funded();
const source = funder.publicKey();

const govern = async (call: { contract: string; function: string; args: xdr.ScVal[] }) => {
  const { proposal } = await draftSmartProposal(server, network, {
    account: treasury,
    call,
    ruleIds: 0,
    sourceAccount: source,
  });
  const ready = await prepareExecution(server, proposal, await approve(2)(proposal), {
    payer: source,
  });
  const out = await submitExecution(server, ready, funder);
  if (out.status !== "SUCCESS") throw new Error(`governance call failed ${out.hash}`);
};

await setup("approve: set up an account with a limited and an unlimited native rule", async () => {
  const dep = await deploySmartAccount(server, network, funder, {
    wasmHash: C.accountWasmHash,
    signers,
    policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
  });
  treasury = dep.account;
  const addRule = (name: string, policies: { policy: string; params: xdr.ScVal }[]) =>
    govern({
      contract: treasury,
      function: "add_context_rule",
      args: [
        scopeScVal({ kind: "call", contract: C.nativeAsset }),
        xdrString(name),
        voidVal(),
        vec(signers.map(signerScVal)),
        policiesMap(policies),
      ],
    });
  await addRule("limited", [
    { policy: C.thresholdPolicy, params: thresholdParams(2) },
    { policy: C.spendingLimitPolicy, params: spendingLimitParams(100n * XLM, 17_280) },
  ]);
  await addRule("unlimited", [{ policy: C.thresholdPolicy, params: thresholdParams(2) }]);
  await sendNative(funder, treasury, 500n * XLM);
  const rules = await readAccountRules(server, network, TESTNET_POLICIES, treasury, source);
  ids.limited = rules.find((r) => r.name === "limited")?.id ?? -1;
  ids.unlimited = rules.find((r) => r.name === "unlimited")?.id ?? -1;
  return `${treasury} rules limited=${ids.limited} unlimited=${ids.unlimited}`;
});

const tryApprove = async (ruleId: number): Promise<string> => {
  const latest = (await server.getLatestLedger()).sequence;
  const { proposal } = await draftSmartProposal(server, network, {
    account: treasury,
    call: {
      contract: C.nativeAsset,
      function: "approve",
      args: [
        address(treasury),
        address(spender.publicKey()),
        i128(400n * XLM),
        xdr.ScVal.scvU32(latest + 5000),
      ],
    },
    ruleIds: ruleId,
    sourceAccount: source,
  });
  const ready = await prepareExecution(server, proposal, await approve(2)(proposal), {
    payer: source,
  });
  const out = await submitExecution(server, ready, funder);
  return `executed ${out.status} ${explorer(out.hash)}`;
};

if (treasury) {
  for (const [label, id] of [
    ["limited rule", ids.limited],
    ["unlimited payout rule", ids.unlimited],
    ["Default rule", ids.default],
  ] as const) {
    await observed(`approve under the ${label}: what the rule does with it`, async () => {
      try {
        return `RESULT ${await tryApprove(id)}`;
      } catch (e) {
        return `RESULT refused: ${e instanceof Error ? e.message : String(e)}`;
      }
    });
  }
  await observed(
    "transfer_from by the spender after an approve under the unlimited rule: whether it gets past the limit",
    async () => {
      const out = await invokeAsSource(server, network, spender, {
        contract: C.nativeAsset,
        function: "transfer_from",
        args: [
          address(spender.publicKey()),
          address(treasury),
          address(spender.publicKey()),
          i128(300n * XLM),
        ],
      });
      return `RESULT spender transfer_from of 300 XLM against a 100 XLM limit: ${out.status} ${explorer(out.hash)}`;
    },
  );
}

finish("hardening spikes");
