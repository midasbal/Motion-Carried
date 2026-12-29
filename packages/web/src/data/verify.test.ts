import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChainReaders, recognise } from "@motion-carried/core";
import { horizonFetch, tamperedPackPair } from "@motion-carried/core/fixtures";
import { Address, xdr } from "@stellar/stellar-sdk";
import { ACCOUNT, emptyHorizon, fakePool, ID, POOL_ERROR, testApp } from "./test-support.js";
import { loadVerify, recognisedSentence, verifySource } from "./verify.js";

test("the page says what it recognised before it does anything", () => {
  assert.match(recognisedSentence(recognise(ID)), /proposal id or a transaction hash/);
  assert.match(recognisedSentence(recognise(ACCOUNT)), /classic account/);
  assert.match(
    recognisedSentence(
      recognise("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"),
    ),
    /Recognised|Not recognised/,
  );
  assert.match(recognisedSentence(recognise("")), /^Not recognised: /);
});

test("a treasury address leads to its page", async () => {
  const app = testApp(fakePool({}));
  const out = await loadVerify(app, recognise(ACCOUNT));
  assert.deepEqual(out, { kind: "treasury", address: ACCOUNT, href: `/treasury/${ACCOUNT}` });
});

/** A node that holds one contract instance with the executable given. */
function nodeHolding(executable: xdr.ContractExecutable): ChainReaders {
  const instance = new xdr.ScContractInstance({ executable, storage: null });
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
      contract: new Address(CONTRACT).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(instance),
    }),
  );
  return {
    rpc: { getLedgerEntries: async () => ({ entries: [{ val }] }) },
  } as unknown as ChainReaders;
}

const CONTRACT = Address.contract(Buffer.alloc(32, 9)).toString();

test("a token contract is called a token contract, and a contract with code is left to the treasury page", async () => {
  const token = await loadVerify(
    testApp(fakePool({}), nodeHolding(xdr.ContractExecutable.contractExecutableStellarAsset())),
    recognise(CONTRACT),
  );
  assert.equal(token.kind, "message");
  const said = token.kind === "message" ? token.text : "";
  assert.match(said, /is a token contract/);
  assert.doesNotMatch(said, /smart treasury/);
  const code = await loadVerify(
    testApp(
      fakePool({}),
      nodeHolding(xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1))),
    ),
    recognise(CONTRACT),
  );
  assert.deepEqual(code, { kind: "treasury", address: CONTRACT, href: `/treasury/${CONTRACT}` });
  assert.doesNotMatch(recognisedSentence(recognise(CONTRACT)), /, a smart treasury\.$/);
});

test("something unrecognised gets its reason and nothing else", async () => {
  const out = await loadVerify(testApp(fakePool({})), recognise("hello world"));
  assert.equal(out.kind, "message");
});

test("a file that is not a proposal says it did not verify and shows nothing of it", async () => {
  const out = await loadVerify(testApp(fakePool({})), {
    kind: "proposal-bundle",
    text: JSON.stringify({ format: "motion-carried-proposal", version: 1, proposal: {} }),
  });
  assert.equal(out.kind, "message");
  assert.match(out.kind === "message" ? out.text : "", /did not verify/);
});

test("an id that is neither a proposal nor a transaction says both", async () => {
  const pool = fakePool({
    [`/v1/proposals/${ID}`]: POOL_ERROR("not_found", "no such proposal"),
    [`/v1/transactions/${ID}`]: { items: [] },
  });
  const app = testApp(pool, { horizon: emptyHorizon });
  const out = await loadVerify(app, recognise(ID));
  assert.equal(out.kind, "message");
  const text = out.kind === "message" ? out.text : "";
  assert.match(text, /No proposal has this id/);
  assert.match(text, /not a transaction on the testnet/);
});

test("an id with no pool configured is read as a transaction only", async () => {
  const app = testApp(
    fakePool({}),
    { horizon: emptyHorizon },
    { VITE_NETWORK: "mainnet", VITE_POOL_URL: "" },
  );
  const out = await loadVerify(app, recognise(ID));
  assert.equal(out.kind, "message");
  assert.match(out.kind === "message" ? out.text : "", /no pool is configured/);
});

test("an audit pack for another network is not checked against this one", async () => {
  const pack = { statement: { network: "mainnet" } };
  const out = await loadVerify(testApp(fakePool({})), {
    kind: "audit-pack",
    pack: pack as never,
  });
  assert.match(
    out.kind === "message" ? out.text : "",
    /for the mainnet and this app reads the testnet/,
  );
});

test("Verify is about the typed text, else the chosen file, never an empty field over a file", () => {
  const file = { name: "pack.json" };
  assert.equal(verifySource("", file), file);
  assert.equal(verifySource("  ", file), file);
  assert.equal(verifySource("GABC", file), "GABC");
  assert.equal(verifySource("", undefined), "");
});

test("the Verify page passes an honest audit pack and refuses one with a changed payee, with the line that differs", async (t) => {
  const pair = await tamperedPackPair();
  t.mock.method(globalThis, "fetch", horizonFetch(pair.world));
  const app = testApp(fakePool({}));
  const good = await loadVerify(app, { kind: "audit-pack", pack: pair.honest });
  assert.equal(good.kind, "audit");
  assert.doesNotMatch(good.kind === "audit" ? good.text : "", /^FAILED/m);
  assert.match(good.kind === "audit" ? good.text : "", /^HOLDS +\d+ movements? were read again/m);
  const bad = await loadVerify(app, { kind: "audit-pack", pack: pair.tampered });
  assert.equal(bad.kind, "audit");
  const text = bad.kind === "audit" ? bad.text : "";
  assert.match(text, /counterparty is G[A-Z0-9]+ in the pack and G[A-Z0-9]+ on the chain/);
  assert.ok(text.includes(pair.stranger));
  assert.equal(
    bad.kind === "audit" ? bad.attest : undefined,
    undefined,
    "a failed pack cannot be vouched for",
  );
});
