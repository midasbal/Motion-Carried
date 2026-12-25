import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Account, Keypair, type rpc, StrKey, type Transaction } from "@stellar/stellar-sdk";
import { TransactionUnknown } from "../chain.js";
import { TESTNET } from "../network.js";
import { contractIdFromSalt, DeploymentUnknown, deployContract } from "./deploy.js";

test("the contract a deployment creates is known before it lands: deployer, salt and network decide it", () => {
  // The same vector as a live createCustomContract simulation answered for.
  const deployer = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
  assert.equal(
    contractIdFromSalt(TESTNET.passphrase, deployer, Buffer.alloc(32, 5)),
    "CC66BXS6E37C6CKT6KFHGZ7NUS5WEQN3Q2HGJTNC2B6WYEGYYCARHYTQ",
  );
  assert.notEqual(
    contractIdFromSalt(TESTNET.passphrase, deployer, Buffer.alloc(32, 6)),
    contractIdFromSalt(TESTNET.passphrase, deployer, Buffer.alloc(32, 5)),
  );
});

test("a deployment whose result never shows up names the contract it would have created, and the hash", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const funder = Keypair.random();
    let sentTx: Transaction | undefined;
    const server = {
      getAccount: async () => new Account(funder.publicKey(), "3"),
      getFeeStats: async () => ({ sorobanInclusionFee: { p90: "100" } }),
      prepareTransaction: async (tx: Transaction) => tx,
      sendTransaction: async (tx: Transaction) => {
        sentTx = tx;
        return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") };
      },
      getTransaction: async () => ({ status: "NOT_FOUND" }),
    } as unknown as rpc.Server;
    const running = deployContract(server, TESTNET, funder, "ab".repeat(32));
    const settled = running.then(
      () => undefined,
      (e: unknown) => e,
    );
    for (let i = 0; i < 200; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      mock.timers.tick(1500);
    }
    const e = await settled;
    assert.ok(e instanceof DeploymentUnknown);
    assert.ok(e instanceof TransactionUnknown);
    assert.equal(e.hash, Buffer.from((sentTx as Transaction).hash()).toString("hex"));
    assert.ok(StrKey.isValidContract(e.contract));
    assert.match(e.message, new RegExp(`the contract it created is ${e.contract}`));
    // The address is the one this very transaction's salt gives.
    assert.ok(sentTx);
    const func = (
      sentTx.operations[0] as unknown as {
        func: {
          createContractV2: {
            contractIdPreimage: { fromAddress: { salt: Buffer } };
          };
        };
      }
    ).func;
    assert.equal(
      e.contract,
      contractIdFromSalt(
        TESTNET.passphrase,
        funder.publicKey(),
        func.createContractV2.contractIdPreimage.fromAddress.salt,
      ),
    );
  } finally {
    mock.timers.reset();
  }
});
