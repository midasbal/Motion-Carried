import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import type { RuleView } from "../accounts/rules.js";
import { OrderRefused, requirePoliciesReadable } from "./read.js";

const UNKNOWN = StrKey.encodeContract(Buffer.alloc(32, 21));
const THRESHOLD = StrKey.encodeContract(Buffer.alloc(32, 22));
const rule = (id: number, address: string, kind: "unknown" | "threshold"): RuleView => ({
  id,
  name: `rule ${id}`,
  scope: { kind: "default" },
  validUntil: null,
  signers: [],
  policies: [{ address, kind }],
});

/** An RPC that answers the instance of each contract in `known` with code `hash`, or fails. */
function server(known: Record<string, string>, fail = false): rpc.Server {
  return {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      if (fail) throw new Error("the node did not answer");
      return {
        entries: keys.flatMap((k) => {
          if (k.type !== "contractData") return [];
          const address = Address.fromScAddress(k.contractData.contract).toString();
          const hash = known[address];
          if (hash === undefined) return [];
          return [
            {
              key: k,
              val: xdr.LedgerEntryData.contractData(
                new xdr.ContractDataEntry({
                  ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
                  contract: k.contractData.contract,
                  key: xdr.ScVal.scvLedgerKeyContractInstance(),
                  durability: xdr.ContractDataDurability.persistent,
                  val: xdr.ScVal.scvContractInstance(
                    new xdr.ScContractInstance({
                      executable: xdr.ContractExecutable.contractExecutableWasm(
                        Buffer.from(hash, "hex") as never,
                      ),
                      storage: null,
                    }),
                  ),
                }),
              ),
            },
          ];
        }),
      };
    },
  } as unknown as rpc.Server;
}

test("an order is not created while the code of a policy on the treasury cannot be read", async () => {
  const rules = [rule(1, THRESHOLD, "threshold"), rule(2, UNKNOWN, "unknown")];
  // The node fails: refused, naming the policy and the rule, and saying to try again.
  await assert.rejects(
    () => requirePoliciesReadable(server({}, true), rules),
    (e: unknown) =>
      e instanceof OrderRefused &&
      e.message.includes(UNKNOWN) &&
      e.message.includes('rule 2 "rule 2"') &&
      /nothing was built\. Try again/.test(e.message),
  );
  // The node answers but has no such contract: just as unread.
  await assert.rejects(() => requirePoliciesReadable(server({}), rules), OrderRefused);
  // The code is read (whatever it is): nothing to refuse.
  await requirePoliciesReadable(server({ [UNKNOWN]: "ab".repeat(32) }), rules);
  // No policy of an unknown kind: nothing is read at all.
  await requirePoliciesReadable(server({}, true), [rule(1, THRESHOLD, "threshold")]);
});
