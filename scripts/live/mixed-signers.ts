import {
  type Approval,
  address,
  addressCredentials,
  type approvalSigner,
  bytes,
  TESTNET_CONTRACTS as C,
  crossCheckDigest,
  delegatedSigner,
  deploySmartAccount,
  draftSmartProposal,
  ed25519Signer,
  externalSigner,
  i128,
  prepareExecution,
  scStruct,
  signDelegated,
  signEd25519,
  signerScVal,
  submitExecution,
  thresholdParams,
  u32,
  vec,
  verifySmartProposal,
} from "@motion-carried/core";
import {
  Account,
  authorizeEntry,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  explorer,
  finish,
  funded,
  network,
  observed,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * Mixed signer kinds: one rule with External Ed25519 and Delegated G signers.
 * The signature map must be in host order (Delegated before External); the
 * experiment below tries each order against the network and shows which ones it refuses.
 */
const funder = await funded("standard");
const payee = await funded();
const externals = [Keypair.random(), Keypair.random()];
const delegates = [await funded(), await funded()];
const refs = [
  ...externals.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
  ...delegates.map((k) => delegatedSigner(k.publicKey())),
];

let account = "";
await setup(
  "mixed rule: deploy an account with two External and two Delegated signers, threshold 2",
  async () => {
    const d = await deploySmartAccount(server, network, funder, {
      wasmHash: C.accountWasmHash,
      signers: refs,
      policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
    });
    account = d.account;
    return `${account} ${explorer(d.outcome.hash)}`;
  },
);
if (!account) finish("mixed signers");
await setup("mixed rule: fund the account", async () =>
  explorer(await sendNative(funder, account, 20n * XLM)),
);

const draft = async () =>
  (
    await draftSmartProposal(server, network, {
      account,
      call: {
        contract: C.nativeAsset,
        function: "transfer",
        args: [address(account), address(payee.publicKey()), i128(XLM)],
      },
      ruleIds: 0,
      sourceAccount: funder.publicKey(),
    })
  ).proposal;

/** The kind of each signer in the signature map of a built transaction, in the order it is sent. */
function signerKinds(tx: Transaction): string[] {
  const op = tx.operations[0];
  const entry = op?.type === "invokeHostFunction" ? op.auth?.[0] : undefined;
  const payload = entry ? addressCredentials(entry)?.signature : undefined;
  if (payload?.type !== "scvMap") throw new Error("the transaction carries no signature map");
  const signers = payload.map?.find(
    (e) => e.key.type === "scvSymbol" && String(e.key.value) === "signers",
  )?.val;
  if (signers?.type !== "scvMap") throw new Error("the signature map names no signers");
  return (signers.map ?? []).map((e) => {
    const tag = e.key.type === "scvVec" ? e.key.vec?.[0] : undefined;
    return tag?.type === "scvSymbol" ? String(tag.value) : "?";
  });
}

const first = await draft();
await step("mixed rule: the account's own digest equals the local one", async () => {
  const v = verifySmartProposal(first);
  const c = await crossCheckDigest(server, network.passphrase, {
    account,
    ruleIds: first.ruleIds,
    signaturePayload: v.payload,
    sourceAccount: funder.publicKey(),
  });
  if (c.onChain !== first.digest)
    throw new Error(`digest mismatch: proposal ${first.digest}, account ${c.onChain}`);
  return "digests equal";
});

await step(
  "mixed rule: one External and one Delegated approve, host order, submitted",
  async () => {
    const approvals: Approval[] = [
      signEd25519(first, externals[0] as Keypair, C.ed25519Verifier),
      await signDelegated(first, delegates[1] as Keypair),
    ];
    const ready = await prepareExecution(server, first, approvals, { payer: funder.publicKey() });
    // The approvals were given External first; what is sent must be in host order.
    const order = signerKinds(ready.transaction).join(", ");
    if (order !== "Delegated, External") throw new Error(`the signature map is in order ${order}`);
    const out = await submitExecution(server, ready, funder);
    if (out.status !== "SUCCESS") throw new Error(`transaction ${out.hash} failed`);
    return `${order}; ${explorer(out.hash)} ledger ${out.ledger}`;
  },
);

const second = await draft();
await step("mixed rule: the other pair (External and Delegated) also works", async () => {
  const approvals: Approval[] = [
    await signDelegated(second, delegates[0] as Keypair),
    signEd25519(second, externals[1] as Keypair, C.ed25519Verifier),
  ];
  const ready = await prepareExecution(server, second, approvals, { payer: funder.publicKey() });
  const out = await submitExecution(server, ready, funder);
  if (out.status !== "SUCCESS") throw new Error(`transaction ${out.hash} failed`);
  return `${explorer(out.hash)} ledger ${out.ledger}`;
});

/**
 * Ordering experiment: what does the network do with a signature map in each order?
 * Signatures are garbage on purpose; a decoding refusal (Object, InvalidInput) means the
 * order was rejected, any later failure (signature or authorization) means it was accepted.
 */
const third = await draft();
async function orderOutcome(
  order: { signer: ReturnType<typeof approvalSigner>; sig: Uint8Array }[],
): Promise<string> {
  const items = order.map(
    (o) => new xdr.ScMapEntry({ key: signerScVal(o.signer), val: bytes(o.sig) }),
  );
  const payload = scStruct({
    context_rule_ids: vec(third.ruleIds.map(u32)),
    signers: xdr.ScVal.scvMap(items),
  });
  const unsigned = xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(third.accountEntry, "base64"));
  const entry = await authorizeEntry(
    unsigned,
    async () => ({ signatureScVal: payload, address: account }),
    third.expiryLedger,
    network.passphrase,
    account,
  );
  const src = await server.getAccount(funder.publicKey());
  const tx = new TransactionBuilder(new Account(src.accountId(), src.sequenceNumber()), {
    fee: "10000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: third.call.contract,
        function: third.call.function,
        args: third.call.args.map((a) => xdr.ScVal.fromXDR(Buffer.from(a, "base64"))),
        auth: [entry],
      }),
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx, undefined, "enforce");
  if (!("error" in sim)) return "accepted";
  const m = /Error\((\w+), (#?\w+)\)/.exec(sim.error);
  return m ? `refused with ${m[0]}` : sim.error.slice(0, 80);
}
const E = (k: Keypair) => ({
  signer: ed25519Signer(C.ed25519Verifier, k.rawPublicKey()),
  sig: new Uint8Array(64),
});
const D = (k: Keypair) => ({ signer: delegatedSigner(k.publicKey()), sig: new Uint8Array(0) });
const byHex = (a: Keypair, b: Keypair) =>
  Buffer.compare(Buffer.from(a.rawPublicKey()), Buffer.from(b.rawPublicKey()));
const [lo, hi] = [...externals].sort(byHex) as [Keypair, Keypair];
// A passkey-like key (65 byte key starting 0x04 plus a 16 byte credential id) next to an Ed25519 key whose
// first byte is above 0x04: lexicographic order puts the passkey first, XDR byte order (length first) the Ed25519 key.
let longFirst = Keypair.random();
while ((longFirst.rawPublicKey()[0] as number) <= 4) longFirst = Keypair.random();
const passkeyLike = {
  signer: externalSigner(C.ed25519Verifier, new Uint8Array([4, ...new Uint8Array(80).fill(9)])),
  sig: new Uint8Array(64),
};
const results: [string, string][] = [
  ["Delegated then External (host order)", await orderOutcome([D(delegates[0] as Keypair), E(lo)])],
  [
    "External then Delegated (reverse of host order)",
    await orderOutcome([E(lo), D(delegates[0] as Keypair)]),
  ],
  ["two External, ascending keys", await orderOutcome([E(lo), E(hi)])],
  ["two External, descending keys", await orderOutcome([E(hi), E(lo)])],
  [
    "shorter key data first (the order XDR bytes give)",
    await orderOutcome([E(longFirst), passkeyLike]),
  ],
  [
    "longer key data first when it sorts first by content (host order)",
    await orderOutcome([passkeyLike, E(longFirst)]),
  ],
];
await observed(
  "ordering experiment: how the network treats each map order (garbage signatures)",
  async () => results.map(([k, v]) => `${k}: ${v}`).join("; "),
);
finish("mixed signers");
