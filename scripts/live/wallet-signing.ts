import {
  address,
  TESTNET_CONTRACTS as C,
  delegatedSigner,
  deploySmartAccount,
  describeProposal,
  draftSmartProposal,
  ed25519Signer,
  fromBase64,
  i128,
  prepareExecution,
  signDelegatedWithWallet,
  signEd25519,
  submitExecution,
  thresholdParams,
  type WalletAuthEntrySigner,
} from "@motion-carried/core";
import { hash, Keypair } from "@stellar/stellar-sdk";
import { THRESHOLD_REFUSED } from "./checks.js";
import {
  explorer,
  finish,
  funded,
  network,
  refusal,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * The wallet signing path without a wallet: a delegated G signer signs its nested entry
 * through the same callback the browser uses for the Varial extension. The "wallet" here
 * is a local key that, like the extension, signs the SHA-256 of the preimage it is shown.
 * Proves the network accepts a nested entry produced that way; the extension's own screen
 * and behaviour can only be checked by hand.
 */
const funder = await funded("standard");
const walletKey = await funded();
const edKey = Keypair.random();
const payee = await funded();

const wallet: WalletAuthEntrySigner = async (preimageXdr) => ({
  signature: walletKey.sign(hash(fromBase64(preimageXdr))),
  signerAddress: walletKey.publicKey(),
});

let account = "";
await setup("deploy: a wallet G address (delegated) plus an Ed25519 key, 2 approvals", async () => {
  const d = await deploySmartAccount(server, network, funder, {
    wasmHash: C.accountWasmHash,
    signers: [
      delegatedSigner(walletKey.publicKey()),
      ed25519Signer(C.ed25519Verifier, edKey.rawPublicKey()),
    ],
    policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
  });
  account = d.account;
  await sendNative(funder, account, 100n * XLM);
  return `${account} ${explorer(d.outcome.hash)}`;
});
if (!account) finish("wallet signing");

const draft = async () =>
  (
    await draftSmartProposal(server, network, {
      account,
      call: {
        contract: C.nativeAsset,
        function: "transfer",
        args: [address(account), address(payee.publicKey()), i128(5n * XLM)],
      },
      ruleIds: 0,
      sourceAccount: funder.publicKey(),
    })
  ).proposal;
const proposal = await draft();

await step("the decode states the payment before anything is signed", async () => {
  const text = describeProposal(proposal)
    .lines.map((l) => l.text)
    .join(" | ");
  if (!/Send 5 XLM/.test(text)) throw new Error(text);
  return text;
});

await step(
  "wallet-signed nested entry (a local key stands in for the wallet) plus Ed25519 approval: simulate with both, submit",
  async () => {
    const ed = signEd25519(proposal, edKey, C.ed25519Verifier);
    const delegated = await signDelegatedWithWallet(proposal, walletKey.publicKey(), wallet);
    const ready = await prepareExecution(server, proposal, [ed, delegated], {
      payer: funder.publicKey(),
    });
    const out = await submitExecution(server, ready, funder);
    if (out.status !== "SUCCESS") throw new Error(`failed on chain ${out.hash}`);
    return explorer(out.hash);
  },
);

await refusal(
  "a wallet that signs with another account is refused before submission",
  () =>
    signDelegatedWithWallet(proposal, walletKey.publicKey(), async (x) => ({
      ...(await wallet(x)),
      signerAddress: payee.publicKey(),
    })),
  /not with/,
);
await refusal(
  "the wallet approval alone does not reach the threshold",
  async () => {
    // A new proposal: the first one has run, and its used nonce would refuse it for that.
    const fresh = await draft();
    const delegated = await signDelegatedWithWallet(fresh, walletKey.publicKey(), wallet);
    return prepareExecution(server, fresh, [delegated], { payer: funder.publicKey() });
  },
  THRESHOLD_REFUSED,
);
finish("wallet signing");
