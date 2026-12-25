import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Address, xdr } from "@stellar/stellar-sdk";
import { assembleProposal, summarizeContexts } from "../accounts/proposal.js";
import { PINNED_TESTNET_CONTRACTS } from "../accounts/registry.js";
import { TESTNET } from "../network.js";
import { standingOrderPolicy } from "../orders/pin.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { governanceOfChunk } from "./lines.js";

/**
 * The lines for changes to the treasury, written from the decode of an entry, against the table of
 * policies the Rust checker carries and against a call tree of the shape a real proposal has.
 */

const rustSource = readFileSync(
  new URL("../../../../contracts/digest-check/src/gov.rs", import.meta.url),
  "utf8",
);

test("the policies the Rust checker knows by address are the ones this product pins", () => {
  const table = [...rustSource.matchAll(/\(\s*"(C[A-Z2-7]{55})",\s*Kind::(\w+),?\s*\)/g)].map(
    (m) => [m[1], m[2]],
  );
  const pinned = new Map<string, string>(
    PINNED_TESTNET_CONTRACTS.filter((c) => c.role === "policy").map((c) => [
      c.address,
      c.name === "threshold policy"
        ? "Threshold"
        : c.name === "weighted threshold policy"
          ? "Weighted"
          : "SpendingLimit",
    ]),
  );
  pinned.set(standingOrderPolicy(TESTNET) as string, "Order");
  assert.equal(table.length, pinned.size, "the same number of policies");
  for (const [address, kind] of table) {
    assert.equal(pinned.get(address as string), kind, `${address} is a ${kind}`);
  }
});

const sym = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
const addr = (a: string): xdr.ScVal => new Address(a).toScVal();

function entryOf(
  account: string,
  root: {
    contract: string;
    fn: string;
    args: xdr.ScVal[];
    subs?: xdr.SorobanAuthorizedInvocation[];
  },
): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(account).toScAddress(),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 10,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(root.contract).toScAddress(),
          functionName: root.fn,
          args: root.args,
        }),
      ),
      subInvocations: root.subs ?? [],
    }),
  }).toXDR("base64");
}

const ACCOUNT = "CCS5LSP2KBTJX2AFYTASIQKYWSLYF4BNHGLU6LWZK4RTWVQ5VADIFF43";

/** The line for an entry, from the decode of the proposal the entry makes. */
function governanceOfEntry(entryBase64: string): string {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(entryBase64, "base64");
  const contexts = summarizeContexts(entry);
  const root = contexts[0] as (typeof contexts)[number];
  return governanceOfChunk(
    assembleProposal({
      network: TESTNET,
      account: ACCOUNT,
      wasmHash: TESTNET_CONTRACTS.accountWasmHash,
      call: { contract: root.contract, function: root.function, args: root.args },
      entry,
      ruleIds: contexts.map(() => 0),
    }),
  );
}
const OTHER = "CAZ2WFUDXGX265LOEARFEOYYUL6F4BYWXZLGUAWZNJY3MRFPNLSZVS4S";

test("a payment among changes is not an item, and a call under a call is read in tree order", () => {
  const transfer = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(OTHER).toScAddress(),
        functionName: "transfer",
        args: [
          addr(ACCOUNT),
          addr(OTHER),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 5n })),
        ],
      }),
    ),
    subInvocations: [],
  });
  const line = governanceOfEntry(
    entryOf(ACCOUNT, {
      contract: ACCOUNT,
      fn: "remove_context_rule",
      args: [xdr.ScVal.scvU32(4)],
      subs: [transfer],
    }),
  );
  assert.equal(line, "remove-rule|4");
});

test("a call on another contract and a function the account has no shape for are not read", () => {
  assert.equal(
    governanceOfEntry(
      entryOf(ACCOUNT, { contract: OTHER, fn: "remove_context_rule", args: [xdr.ScVal.scvU32(4)] }),
    ),
    `notread|${OTHER}|remove_context_rule`,
  );
  assert.equal(
    governanceOfEntry(entryOf(ACCOUNT, { contract: ACCOUNT, fn: "set_signer_weight", args: [] })),
    `notread|${ACCOUNT}|set_signer_weight`,
  );
  assert.equal(
    governanceOfEntry(
      entryOf(ACCOUNT, { contract: ACCOUNT, fn: "remove_context_rule", args: [sym("x")] }),
    ),
    `notread|${ACCOUNT}|remove_context_rule`,
  );
});
