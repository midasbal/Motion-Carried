import assert from "node:assert/strict";
import { test } from "node:test";
import {
  address,
  assembleProposal,
  TESTNET_CONTRACTS as C,
  i128,
  newProposal,
  type Proposal,
  TESTNET,
} from "@motion-carried/core";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { POOL_PRIVACY_NOTE, showAndConfirm, viewOf } from "./shared.js";

const NOW = 1_800_000_000;
const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const TREASURY = StrKey.encodeContract(raw(1));
const SIX = StrKey.encodeContract(raw(2));
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));

/** A payout of 500000 base units of a token, as a proposal. */
function payoutOf(token: string): Proposal {
  const call = {
    contract: token,
    function: "transfer",
    args: [address(TREASURY), address(PAYEE), i128(500_000n)],
  };
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(TREASURY).toScAddress(),
        nonce: xdr.Int64.fromString("5"),
        signatureExpirationLedger: 6_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(token).toScAddress(),
          functionName: call.function,
          args: call.args,
        }),
      ),
      subInvocations: [],
    }),
  });
  return newProposal({
    kind: "smart",
    network: "testnet",
    creator: Keypair.random().publicKey(),
    createdAt: NOW,
    chunks: [
      assembleProposal({
        network: TESTNET,
        account: TREASURY,
        wasmHash: C.accountWasmHash,
        call,
        entry,
        ruleIds: [1],
      }),
    ],
  });
}

/** A node that cannot give the treasury's state (the ledger read fails) and answers `decimals` for the token when asked. */
const node = (decimals: number | undefined) =>
  ({
    getLatestLedger: async () => {
      throw new Error("the node is down");
    },
    getLedgerEntries: async () => ({ latestLedger: 1, entries: [] }),
    simulateTransaction: async () =>
      decimals === undefined
        ? { error: "HostError: Error(WasmVm, MissingValue)", events: [] }
        : {
            minResourceFee: "1",
            events: [],
            result: { retval: xdr.ScVal.scvU32(decimals), auth: [] },
          },
    _simulateTransaction: async () => ({ error: "x" }),
  }) as never;

function screen(decimals: number | undefined, offline = false) {
  const err: string[] = [];
  const io: Io = {
    out: () => undefined,
    err: (t) => err.push(t),
    terminal: undefined,
    stdinLine: async () => "",
  };
  const ctx = makeContext(
    { offline } as never,
    io,
    {},
    { rpc: () => node(decimals), horizon: () => ({}) as never },
  );
  return { ctx, err };
}

const lineOf = async (ctx: ReturnType<typeof screen>["ctx"], p: Proposal): Promise<string> => {
  const view = await viewOf(ctx, p);
  return (view.chunks[0]?.decode.lines ?? []).map((l) => l.text).join("\n");
};

test("an approver reads a token's amounts in the token's own units, the number the proposer saw", async () => {
  const { ctx, err } = screen(6);
  const text = await lineOf(ctx, payoutOf(SIX));
  assert.match(text, /0\.5 \(its base units read with the 6 decimals the token reports\)/);
  assert.ok(text.includes(SIX), "the token's address stays on the line");
  assert.doesNotMatch(err.join(""), /decimals of/);
});

test("a token whose decimals cannot be read is said so and stays in base units, never read as seven decimals", async () => {
  const { ctx, err } = screen(undefined);
  const text = await lineOf(ctx, payoutOf(SIX));
  assert.match(text, /500000 base units/);
  assert.match(err.join(""), new RegExp(`The decimals of ${SIX} could not be read`));
  const offline = screen(6, true);
  assert.match(await lineOf(offline.ctx, payoutOf(SIX)), /500000 base units/);
  assert.match(offline.err.join(""), /--offline/);
});

test("when the treasury cannot be read the screen says what is not checked and the action needs the typed id", async () => {
  const { ctx, err } = screen(6);
  const p = payoutOf(SIX);
  await assert.rejects(
    showAndConfirm(ctx, p, { verb: "approve", question: "Sign?" }, { yes: true }),
    (e: unknown) => e instanceof UsageError && /live state could not be read/.test(e.message),
  );
  assert.match(
    err.join(""),
    /live rules, the lockout check, the spending room and the contract code are NOT checked/,
  );
});

test("the creation screen says who can read a plan, what private reads change and what they leave open", () => {
  assert.match(POOL_PRIVACY_NOTE, /can be read by anyone who knows the treasury's address/);
  assert.match(
    POOL_PRIVACY_NOTE,
    /unless its signers turn on private reads \(carried treasury private on\)/,
  );
  assert.match(POOL_PRIVACY_NOTE, /operator can read everything either way/);
  assert.match(POOL_PRIVACY_NOTE, /public on the chain once it is paid/);
  assert.match(POOL_PRIVACY_NOTE, /your own pool .* exclude the operator/);
});
