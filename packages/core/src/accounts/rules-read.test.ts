import assert from "node:assert/strict";
import { test } from "node:test";
import { type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { buildAuthorityMap, renderAuthorityMap } from "../authority/index.js";
import { TESTNET } from "../network.js";
import { ruleExpiries } from "../rent/health.js";
import { address, sym, u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { readAccountRules } from "./rules.js";
import { TESTNET_POLICIES } from "./template.js";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 9));
const SIGNER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const map = (o: Record<string, xdr.ScVal>): xdr.ScVal =>
  xdr.ScVal.scvMap(Object.entries(o).map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })));

/** A rule as the account returns it. */
const ruleValue = (id: number, name: string, policy: string, validUntil: number | null) =>
  map({
    id: u32(id),
    context_type: vec([sym("Default")]),
    name: xdrString(name),
    signers: vec([vec([sym("Delegated"), address(SIGNER)])]),
    signer_ids: vec([u32(1)]),
    policies: vec([address(policy)]),
    policy_ids: vec([u32(1)]),
    valid_until: validUntil === null ? voidVal() : u32(validUntil),
  });

const limitData = map({
  spending_limit: xdr.ScVal.scvI128(
    new xdr.Int128Parts({ hi: xdr.Int64.fromString("0"), lo: xdr.Uint64.fromString("1000") }),
  ),
  period_ledgers: u32(100),
  spending_history: vec([]),
  cached_total_spent: xdr.ScVal.scvI128(
    new xdr.Int128Parts({ hi: xdr.Int64.fromString("0"), lo: xdr.Uint64.fromString("0") }),
  ),
});

interface Chain {
  /** The rule ids the account holds now. */
  readonly rules: () => Map<number, xdr.ScVal>;
  /** What a read of the spending limit data of a rule answers. */
  readonly limit: (id: number) => "data" | "gone";
}

/** A node that answers the account's and the policies' view functions from `chain`. */
function node(chain: Chain): { server: rpc.Server; calls: string[] } {
  const calls: string[] = [];
  const server = {
    simulateTransaction: async (tx: unknown) => {
      const call = (
        (tx as { operations: unknown[] }).operations[0] as {
          func: { invokeContract: { functionName: string | Uint8Array; args: { u32?: number }[] } };
        }
      ).func.invokeContract;
      const fn = call.functionName.toString();
      const args = call.args;
      calls.push(fn);
      const ok = (retval: xdr.ScVal) => ({ result: { retval }, events: [] });
      const fail = (code: number) => ({
        error: `HostError: Error(Contract, #${code})`,
        events: [],
      });
      if (fn === "get_context_rules_count") return ok(u32(chain.rules().size));
      if (fn === "get_context_rule") {
        const v = chain.rules().get(args[0]?.u32 ?? -1);
        return v ? ok(v) : fail(3000);
      }
      if (fn === "get_threshold") return ok(u32(1));
      if (fn === "get_spending_limit_data")
        return chain.limit(args[0]?.u32 ?? -1) === "data" ? ok(limitData) : fail(3220);
      throw new Error(`unexpected read ${fn}`);
    },
    _simulateTransaction: async () => ({}),
  } as unknown as rpc.Server;
  return { server, calls };
}

const read = (server: rpc.Server) =>
  readAccountRules(server, TESTNET, TESTNET_POLICIES, ACCOUNT, TESTNET_READ_SOURCE);

const governance = ruleValue(1, "governance", TESTNET_POLICIES.threshold, null);
const payout = (until: number | null) =>
  ruleValue(2, "payout", TESTNET_POLICIES.spendingLimit, until);

test("a rule whose end has passed is read like any other and every reader shows it as ended", async () => {
  const { server } = node({
    rules: () =>
      new Map([
        [1, governance],
        [2, payout(100)],
      ]),
    limit: () => "data",
  });
  const rules = await read(server);
  assert.deepEqual(
    rules.map((r) => [r.id, r.validUntil]),
    [
      [1, null],
      [2, 100],
    ],
  );
  const ended = rules[1];
  assert.equal(ended?.policies[0]?.kind, "spending-limit");
  assert.equal(ended?.policies[0]?.limit, 1000n);
  const ledger = 500;
  const findings = ruleExpiries(rules, { account: ACCOUNT, batchContracts: [], ledger });
  assert.ok(
    findings.some((f) => /ended|expired/i.test(f.message) && /payout/.test(f.message)),
    findings.map((f) => f.message).join(" | "),
  );
  const authority = buildAuthorityMap({
    kind: "smart",
    account: ACCOUNT,
    state: { ledger, wasmHash: "00", rules, headroom: {}, units: {} },
    label: () => "key",
  } as never);
  assert.match(renderAuthorityMap(authority, { ledger } as never), /EXPIRED/);
});

test("a rule removed between the read of the rule and the read of its policy is not an error: the read is made again", async () => {
  let removed = false;
  const { server, calls } = node({
    rules: () =>
      new Map(
        removed
          ? [[1, governance]]
          : [
              [1, governance],
              [2, payout(null)],
            ],
      ),
    limit: () => {
      // The removal lands after the rule was read and before its policy data is.
      removed = true;
      return "gone";
    },
  });
  const rules = await read(server);
  assert.deepEqual(
    rules.map((r) => r.id),
    [1],
  );
  assert.ok(calls.filter((c) => c === "get_context_rules_count").length >= 2, "read again");
});

test("a policy that really holds nothing for a listed rule fails after three reads, with one sentence", async () => {
  const { server, calls } = node({
    rules: () =>
      new Map([
        [1, governance],
        [2, payout(null)],
      ]),
    limit: () => "gone",
  });
  await assert.rejects(read(server), /holds nothing for a rule the account lists/);
  assert.equal(calls.filter((c) => c === "get_context_rules_count").length, 3);
});
