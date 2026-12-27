import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Address,
  Keypair,
  nativeToScVal,
  type rpc,
  SorobanDataBuilder,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { ArchivedEntryError } from "../rent/archived.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { gatherFacts, readContractDecimals, readTokenUnits } from "./facts.js";

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 4));
const SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));

const archivedData = (): string =>
  new SorobanDataBuilder()
    .setFootprint(
      [],
      [xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 7) }))],
    )
    .build()
    .toXDR("base64");

test("a token whose entries are archived is a restore to do, not a token that does not answer", async () => {
  const archived = {
    simulateTransaction: async () => ({
      error: "HostError: Error(Storage, ExceededLimit)",
      events: [],
    }),
    _simulateTransaction: async () => ({
      error: "x",
      restorePreamble: { minResourceFee: "100", transactionData: archivedData() },
    }),
  } as unknown as rpc.Server;
  await assert.rejects(
    readContractDecimals(archived, TESTNET, SOURCE, TOKEN),
    (e: unknown) =>
      e instanceof ArchivedEntryError && e.restoreCommand.startsWith("carried restore"),
  );
  const silent = {
    simulateTransaction: async () => ({
      error: "HostError: Error(WasmVm, MissingValue)",
      events: [],
    }),
    _simulateTransaction: async () => ({ error: "x" }),
  } as unknown as rpc.Server;
  assert.equal(await readContractDecimals(silent, TESTNET, SOURCE, TOKEN), undefined);
  const answering = {
    simulateTransaction: async () => ({
      minResourceFee: "1",
      events: [],
      result: { retval: xdr.ScVal.scvU32(6), auth: [] },
    }),
  } as unknown as rpc.Server;
  assert.equal(await readContractDecimals(answering, TESTNET, SOURCE, TOKEN), 6);
});

test("decimals count only as an unsigned integer, and a failed read is told apart from a token with no answer", async () => {
  const answers = (retval: xdr.ScVal): rpc.Server =>
    ({
      simulateTransaction: async () => ({
        minResourceFee: "1",
        events: [],
        result: { retval, auth: [] },
      }),
    }) as unknown as rpc.Server;
  const read = (retval: xdr.ScVal) => readContractDecimals(answers(retval), TESTNET, SOURCE, TOKEN);
  assert.equal(await read(xdr.ScVal.scvU32(0)), 0);
  assert.equal(await read(xdr.ScVal.scvU32(18)), 18);
  assert.equal(await read(xdr.ScVal.scvU64(xdr.Uint64.fromString("6"))), 6);
  // Anything else is no answer: text, a flag, nothing, a signed number, a number beyond any real token.
  assert.equal(await read(xdr.ScVal.scvString("6")), undefined);
  assert.equal(await read(xdr.ScVal.scvBool(true)), undefined);
  assert.equal(await read(xdr.ScVal.scvVoid()), undefined);
  assert.equal(await read(xdr.ScVal.scvI32(6)), undefined);
  assert.equal(await read(xdr.ScVal.scvU32(39)), undefined);
  // The node failing to answer is a failed read, which is not a token that has no decimals.
  const down = {
    simulateTransaction: async () => {
      throw new Error("connect ECONNREFUSED");
    },
  } as unknown as rpc.Server;
  await assert.rejects(readContractDecimals(down, TESTNET, SOURCE, TOKEN), /ECONNREFUSED/);
});

const ISSUER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 5));
const SAC = StrKey.encodeContract(Buffer.alloc(32, 6));
const OWN = StrKey.encodeContract(Buffer.alloc(32, 7));
const SILENT = StrKey.encodeContract(Buffer.alloc(32, 8));

/** A node with a Stellar Asset Contract for USDC, a token with six decimals and one that answers nothing. */
function tokenNode(counts: { simulations: number }): rpc.Server {
  return {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 1,
      entries: keys.flatMap((k): unknown[] => {
        if (k.type !== "contractData") return [];
        const contract = Address.fromScAddress(k.contractData.contract).toString();
        return [
          {
            key: k,
            liveUntilLedgerSeq: 100,
            val: xdr.LedgerEntryData.contractData(
              new xdr.ContractDataEntry({
                ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
                contract: k.contractData.contract,
                key: xdr.ScVal.scvLedgerKeyContractInstance(),
                durability: xdr.ContractDataDurability.persistent,
                val: xdr.ScVal.scvContractInstance(
                  new xdr.ScContractInstance({
                    executable:
                      contract === SAC
                        ? xdr.ContractExecutable.contractExecutableStellarAsset()
                        : xdr.ContractExecutable.contractExecutableWasm(
                            Buffer.alloc(32, 9) as never,
                          ),
                    storage: null,
                  }),
                ),
              }),
            ),
          },
        ];
      }),
    }),
    simulateTransaction: async (tx: {
      operations: {
        func: { invokeContract: { contractAddress: xdr.ScAddress; functionName: Buffer } };
      }[];
    }) => {
      counts.simulations++;
      const call = tx.operations[0]?.func.invokeContract;
      const contract = Address.fromScAddress(call?.contractAddress as xdr.ScAddress).toString();
      const fn = String(call?.functionName);
      const answer =
        fn === "balance"
          ? nativeToScVal(0n, { type: "i128" })
          : contract === SAC && fn === "name"
            ? xdr.ScVal.scvString(`USDC:${ISSUER}`)
            : contract === OWN && fn === "decimals"
              ? xdr.ScVal.scvU32(6)
              : undefined;
      return answer
        ? { minResourceFee: "1", events: [], result: { retval: answer, auth: [] } }
        : { error: "HostError: Error(WasmVm, MissingValue)", events: [] };
    },
    _simulateTransaction: async () => ({ error: "x" }),
  } as unknown as rpc.Server;
}

test("token units come from the chain: the network's own asset, a token's own decimals, and what cannot be read is named", async () => {
  const counts = { simulations: 0 };
  const server = tokenNode(counts);
  const read = await readTokenUnits(server, TESTNET, SOURCE, [C.nativeAsset, SAC, OWN, SILENT]);
  assert.deepEqual(read.units[C.nativeAsset], { symbol: "XLM", decimals: 7 });
  // A Stellar Asset Contract names its asset in full, issuer included; seven decimals by definition.
  assert.deepEqual(read.units[SAC], { symbol: `USDC:${ISSUER}`, decimals: 7 });
  // Any other token reports its own decimals and gets no name of its own: it would prove nothing.
  assert.deepEqual(read.units[OWN], { decimals: 6 });
  assert.deepEqual(read.unread, [SILENT]);
  // Decimals never change, so a second read of the same tokens asks the node only about what failed.
  const before = counts.simulations;
  await readTokenUnits(server, TESTNET, SOURCE, [SAC, OWN]);
  assert.equal(counts.simulations, before);
});

test("the facts of a payout name the scale of each token from the chain, and a token that does not answer has none", async () => {
  const server = tokenNode({ simulations: 0 });
  const facts = await gatherFacts(server, {
    lines: [SAC, OWN, SILENT].map((contract, i) => ({
      line: i + 1,
      to: Keypair.random().publicKey(),
      amount: "1",
      asset: { kind: "contract" as const, contract },
    })),
    treasury: C.nativeAsset,
    kind: "smart",
    network: TESTNET,
    source: SOURCE,
  });
  assert.equal(
    facts.decimals.get(SAC),
    7,
    "a Stellar Asset Contract has seven decimals by definition",
  );
  assert.equal(facts.decimals.get(OWN), 6, "any other token says its own");
  assert.equal(
    facts.decimals.has(SILENT),
    false,
    "a token that does not answer has no scale, so no amount in it is read",
  );
});

test("the facts of an account are read with its liabilities, sponsorship and memo requirement", async () => {
  const payee = Keypair.random().publicKey();
  const treasury = Keypair.random().publicKey();
  const entryFor = (g: string): xdr.AccountEntry =>
    new xdr.AccountEntry({
      accountId: Keypair.fromPublicKey(g).xdrAccountId(),
      balance: g === payee ? 90_000_000n : 500_000_000n,
      seqNum: 1n,
      numSubEntries: 3,
      inflationDest: null,
      flags: 1,
      homeDomain: "",
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: xdr.AccountEntryExt.v1(
        new xdr.AccountEntryExtensionV1({
          liabilities: new xdr.Liabilities({ buying: 7n, selling: 11n }),
          ext: xdr.AccountEntryExtensionV1Ext.v2(
            new xdr.AccountEntryExtensionV2({
              numSponsored: 2,
              numSponsoring: 4,
              signerSponsoringIDs: [],
              ext: xdr.AccountEntryExtensionV2Ext.v0(),
            }),
          ),
        }),
      ),
    });
  const server = {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 77,
      entries: keys.flatMap((k): unknown[] => {
        if (k.type === "account") {
          const g = StrKey.encodeEd25519PublicKey(k.account.accountId.ed25519.toBytes());
          return [{ key: k, val: xdr.LedgerEntryData.account(entryFor(g)) }];
        }
        if (k.type === "data") {
          return [
            {
              key: k,
              val: xdr.LedgerEntryData.data(
                new xdr.DataEntry({
                  accountId: k.data.accountId,
                  dataName: "config.memo_required",
                  dataValue: Buffer.from("1"),
                  ext: xdr.DataEntryExt.v0(),
                }),
              ),
            },
          ];
        }
        return [];
      }),
    }),
  } as unknown as rpc.Server;
  const facts = await gatherFacts(server, {
    lines: [{ line: 1, to: payee, amount: "1", asset: { kind: "native" } }],
    treasury,
    kind: "classic",
    network: TESTNET,
    source: SOURCE,
  });
  assert.equal(facts.ledger, 77);
  assert.deepEqual(facts.accounts.get(payee), {
    balance: 90_000_000n,
    sellingLiabilities: 11n,
    buyingLiabilities: 7n,
    numSubEntries: 3,
    numSponsoring: 4,
    numSponsored: 2,
    flags: 1,
  });
  assert.equal(facts.accounts.get(treasury)?.balance, 500_000_000n);
  assert.ok(facts.memoRequired.has(payee));
  assert.ok(!facts.memoRequired.has(treasury));
});

test("a long payout list reports progress after every batch of keys it reads, so a caller with a time limit sees the read moving", async () => {
  const asked: number[] = [];
  const server = {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      asked.push(keys.length);
      return { latestLedger: 10, entries: [] };
    },
  } as unknown as rpc.Server;
  const lines = Array.from({ length: 500 }, (_, i) => ({
    line: i + 1,
    to: Keypair.random().publicKey(),
    amount: "1",
    asset: { kind: "native" as const },
  }));
  let beats = 0;
  await gatherFacts(server, {
    lines,
    treasury: Keypair.random().publicKey(),
    kind: "classic",
    network: TESTNET,
    source: SOURCE,
    progress: () => {
      beats += 1;
      assert.equal(beats, asked.length, "a beat comes after each batch, not before it");
    },
  });
  assert.ok(asked.length >= 3, `500 payees need several batches, there were ${asked.length}`);
  assert.equal(beats, asked.length, "one beat for every batch read");
});
