import assert from "node:assert/strict";
import { test } from "node:test";
import { type Horizon, Keypair, StrKey } from "@stellar/stellar-sdk";
import { MAINNET, TESTNET } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import { AccountNotFound } from "../proposals/state.js";
import { ReadRefused } from "../refused.js";
import { poolTokenContracts, readTreasuryHealth, tokenContracts } from "./treasury-health.js";

const G = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const C = StrKey.encodeContract(new Uint8Array(32).fill(3));

test("a token is a contract address or CODE:ISSUER, and anything else is refused by name", () => {
  const sac = tokenContracts([`USD:${ISSUER}`], TESTNET.passphrase);
  assert.equal(sac.length, 1);
  assert.match(sac[0] as string, /^C[A-Z2-7]{55}$/);
  assert.deepEqual(tokenContracts([C], TESTNET.passphrase), [C]);
  assert.throws(
    () => tokenContracts(["nope"], TESTNET.passphrase),
    (e: unknown) => e instanceof ReadRefused && /"nope" is not a token/.test(e.message),
  );
});

test("the tokens the pool's books show are the contracts that moved, once each", async () => {
  const client = {
    movements: async () => [
      { asset: "native" },
      { asset: `contract:${C}` },
      { asset: `contract:${C}` },
    ],
  } as unknown as PoolClient;
  const found = await poolTokenContracts(client, TESTNET.passphrase, G);
  assert.equal(found.includes(C), true);
  assert.equal(new Set(found).size, found.length);
});

test("a reader that is needed must be given, and a classic account the network lacks is typed", async () => {
  await assert.rejects(readTreasuryHealth({}, TESTNET, G), ReadRefused);
  await assert.rejects(readTreasuryHealth({}, MAINNET, C), ReadRefused);
  const missing = {
    loadAccount: async () => {
      throw Object.assign(new Error("Not Found"), { response: { status: 404 } });
    },
  } as unknown as Horizon.Server;
  await assert.rejects(readTreasuryHealth({ horizon: missing }, TESTNET, G), AccountNotFound);
});
