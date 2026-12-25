import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import * as core from "./index.js";

const payer = Keypair.random();
const main = (): Transaction =>
  new TransactionBuilder(new Account(payer.publicKey(), "7"), {
    fee: "100",
    networkPassphrase: Networks.PUBLIC,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "10" }))
    .setTimeout(60)
    .build();

let reached = 0;
const server = {
  sendTransaction: async () => {
    reached += 1;
    return { status: "PENDING", hash: "00" } as never;
  },
};
const horizon = {
  submitTransaction: async () => {
    reached += 1;
    return {} as never;
  },
};
const MAIN = /only reads from mainnet/;

/** Every exported primitive that signs with, or sends for, a key or a signer given a transaction or a passphrase, called with the main network's. */
const primitives: Record<string, () => unknown> = {
  keypairSigner: () => core.keypairSigner(payer).sign(main().toXDR(), Networks.PUBLIC),
  signWith: () => core.signWith(core.keypairSigner(payer), main(), Networks.PUBLIC),
  signSoroban: () => core.signSoroban(core.keypairSigner(payer), main(), Networks.PUBLIC),
  sendSoroban: () =>
    core.sendSoroban(server, core.keypairSigner(payer), main(), Networks.PUBLIC, {
      pacing: { pause: async () => {}, pausesMs: [1] },
    }),
  sendSignedSoroban: () => core.sendSignedSoroban(server, main()),
  sendRetrying: () => core.sendRetrying(server, main()),
  submitRetrying: () => core.submitRetrying(horizon, main()),
  feeBump: () => core.feeBump(main(), payer, "200", Networks.PUBLIC),
  sendClassicChunk: () => core.sendClassicChunk({} as never, main(), { horizon } as never),
};

/**
 * Exported functions whose names say sign, send or submit and that are not in the table above, each
 * with why: the network is decided from the proposal or the network they are given and refused
 * there, or they sign a message and never a transaction.
 */
const elsewhere: Record<string, string> = {
  signClassic: "network of the proposal, refused at its own call",
  signEd25519: "network of the proposal (signingNetwork)",
  signDelegated: "network of the proposal (signingNetwork)",
  signDelegatedAsClassic: "network of the proposal (signingNetwork)",
  signDelegatedWithWallet: "network of the proposal (signingNetwork)",
  signNestedAsClassicAccount: "passphrase refused at its own call",
  signNestedWithKeypair: "passphrase refused at its own call",
  signSessionWithKey: "network of the proposal, through the signers above",
  sendSmartChunk:
    "sends only through the function it is handed, which ends in a primitive of the table above",
  sendPlan: "sends each transaction through sendPriced, which calls assertSigningAllowed",
  sendPriced: "network given, assertSigningAllowed at its own call",
  submitExecution: "network of the prepared execution, assertSigningAllowed at its own call",
  submitSignedExecution: "network given, assertSigningAllowed at its own call",
  signMessage: "signs a message, never a transaction",
  signProposer: "signs a message, never a transaction",
  signAction: "signs a message, never a transaction",
  signWebhookBody: "signs a body with a secret, never a transaction",
  signingNetwork: "is the guard itself",
};

test("every exported primitive that signs or sends refuses the main network's passphrase itself", async () => {
  for (const [name, call] of Object.entries(primitives)) {
    assert.equal(typeof (core as Record<string, unknown>)[name], "function", name);
    await assert.rejects(
      (async () => call())(),
      (e: unknown) => e instanceof Error && MAIN.test(e.message),
      name,
    );
  }
  assert.equal(reached, 0, "nothing reached a server");
});

test("a new exported function that signs or sends is either in the table or named with the reason it needs no guard of its own", () => {
  const found = Object.keys(core).filter(
    (n) =>
      typeof (core as Record<string, unknown>)[n] === "function" &&
      /^(sign|send|submit)[A-Z]|^feeBump$|^keypairSigner$/.test(n),
  );
  const unknown = found.filter((n) => !(n in primitives) && !(n in elsewhere));
  assert.deepEqual(unknown, [], `add each to the table or give the reason: ${unknown.join(", ")}`);
  for (const n of Object.keys(elsewhere)) {
    assert.equal(typeof (core as Record<string, unknown>)[n], "function", `${n} no longer exists`);
  }
});
