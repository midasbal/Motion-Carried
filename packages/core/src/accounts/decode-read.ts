import { Address, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { TESTNET } from "../network.js";
import { standingOrderPolicy } from "../orders/pin.js";
import { readOrderParams } from "../orders/terms.js";
import type {
  PolicyKind4,
  PolicyParams,
  RuleArgument,
  SignerWeightEntry,
} from "./decode-support.js";
import { pinnedContract } from "./registry.js";
import type { Scope } from "./rules.js";
import type { SignerRef } from "./signers.js";

/**
 * The decode's reading of the values a governance call carries, by the shape the contracts
 * declare: a rule number is a `u32`, a signer is `Delegated(address)` or `External(verifier, key
 * bytes)`, a scope is one of the four `ContextRuleType` variants, the parameters of a policy are
 * the struct that policy declares. A value of any other shape is `undefined`, and the decode then
 * records the call as one it did not read; it never guesses. These are the only readings the
 * structured changes of a decoded proposal are made from, and the sentences a person reads name
 * the same values.
 */

const STRICT = new TextDecoder("utf-8", { fatal: true });

/** A symbol's text; a symbol that is not valid UTF-8 is not one this reading knows. */
export function symbolOf(v: xdr.ScVal | undefined): string | undefined {
  if (v?.type !== "scvSymbol") return undefined;
  try {
    return STRICT.decode(v.sym.bytes);
  } catch {
    return undefined;
  }
}

/** The items of a vector value. */
export const itemsOf = (v: xdr.ScVal | undefined): readonly xdr.ScVal[] | undefined =>
  v?.type === "scvVec" ? (v.vec ?? undefined) : undefined;

export const u32Of = (v: xdr.ScVal | undefined): number | undefined =>
  v?.type === "scvU32" ? v.value : undefined;

export const i128Of = (v: xdr.ScVal | undefined): bigint | undefined =>
  v?.type === "scvI128" ? (scValToNative(v) as bigint) : undefined;

export function addressOf(v: xdr.ScVal | undefined): string | undefined {
  if (v?.type !== "scvAddress") return undefined;
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return undefined;
  }
}

/** The bytes of a string value as hex: what a name is, exactly. */
export const nameHexOf = (v: xdr.ScVal | undefined): string | undefined =>
  v?.type === "scvString" ? toHex(v.str.bytes) : undefined;

/** An `Option<u32>`: `null` for none, undefined when it is neither. */
export function optionalLedgerOf(v: xdr.ScVal | undefined): number | null | undefined {
  if (v?.type === "scvVoid") return null;
  return u32Of(v);
}

/** A contract enum value: the variant's name, then its payload. */
function variantOf(v: xdr.ScVal | undefined): [string, readonly xdr.ScVal[]] | undefined {
  const l = itemsOf(v);
  const name = symbolOf(l?.[0]);
  return l && name !== undefined ? [name, l.slice(1)] : undefined;
}

/** A contract struct: exactly these symbol keys, each once; the values in the order asked. */
export function structOf(
  v: xdr.ScVal | undefined,
  names: readonly string[],
): xdr.ScVal[] | undefined {
  if (v?.type !== "scvMap" || !v.map || v.map.length !== names.length) return undefined;
  const out: (xdr.ScVal | undefined)[] = names.map(() => undefined);
  for (const e of v.map) {
    const key = symbolOf(e.key);
    const at = key === undefined ? -1 : names.indexOf(key);
    if (at === -1 || out[at] !== undefined) return undefined;
    out[at] = e.val;
  }
  return out.every((x) => x !== undefined) ? (out as xdr.ScVal[]) : undefined;
}

/** A signer as the account stores it, or undefined when the value is not one. */
export function signerOf(v: xdr.ScVal | undefined): SignerRef | undefined {
  const parts = variantOf(v);
  if (!parts) return undefined;
  const [name, rest] = parts;
  if (name === "Delegated" && rest.length === 1) {
    const a = addressOf(rest[0]);
    return a === undefined ? undefined : { kind: "delegated", address: a };
  }
  const key = rest[1];
  if (name === "External" && rest.length === 2 && key?.type === "scvBytes") {
    const a = addressOf(rest[0]);
    return a === undefined
      ? undefined
      : { kind: "external", verifier: a, keyData: new Uint8Array(key.bytes.value) };
  }
  return undefined;
}

/** A list read item by item; undefined when it is not a list or any item is not readable. */
export function listOf<T>(
  v: xdr.ScVal | undefined,
  one: (x: xdr.ScVal) => T | undefined,
): T[] | undefined {
  const l = itemsOf(v);
  if (!l) return undefined;
  const out: T[] = [];
  for (const x of l) {
    const r = one(x);
    if (r === undefined) return undefined;
    out.push(r);
  }
  return out;
}

/** What a `ContextRuleType` argument covers. */
export function scopeOf(v: xdr.ScVal | undefined): Scope | undefined {
  const parts = variantOf(v);
  if (!parts) return undefined;
  const [name, rest] = parts;
  if (name === "Default" && rest.length === 0) return { kind: "default" };
  if (name === "CallContract" && rest.length === 1) {
    const a = addressOf(rest[0]);
    return a === undefined ? undefined : { kind: "call", contract: a };
  }
  const hash = rest[0];
  if (name === "CreateContract" && rest.length === 1 && hash?.type === "scvBytes") {
    return hash.bytes.value.length === 32
      ? { kind: "create", wasmHash: toHex(hash.bytes.value) }
      : undefined;
  }
  if (name === "CreateContractExternalRef" && rest.length === 2) {
    const a = addressOf(rest[0]);
    const tag = nameHexOf(rest[1]);
    return a === undefined || tag === undefined ? undefined : { kind: "create-ref", owner: a, tag };
  }
  return undefined;
}

/** The policies this product pins by address, and the kind of parameters each takes. */
export function policyKindOf(policy: string): PolicyKind4 | undefined {
  if (policy === standingOrderPolicy(TESTNET)) return "order";
  switch (pinnedContract(policy)?.name) {
    case "threshold policy":
      return "threshold";
    case "weighted threshold policy":
      return "weighted";
    case "spending limit policy":
      return "limit";
    default:
      return undefined;
  }
}

/** The install parameters of one of the four policies, by that policy's own declared fields. */
export function paramsOf(kind: PolicyKind4, v: xdr.ScVal | undefined): PolicyParams | undefined {
  if (kind === "threshold") {
    const n = u32Of(structOf(v, ["threshold"])?.[0]);
    return n === undefined ? undefined : { kind, threshold: n };
  }
  if (kind === "weighted") {
    const f = structOf(v, ["signer_weights", "threshold"]);
    const weights = f?.[0];
    const n = u32Of(f?.[1]);
    if (weights?.type !== "scvMap" || n === undefined) return undefined;
    const entries: SignerWeightEntry[] = [];
    for (const e of weights.map ?? []) {
      const signer = signerOf(e.key);
      const weight = u32Of(e.val);
      if (signer === undefined || weight === undefined) return undefined;
      entries.push({ signer, weight });
    }
    return { kind, threshold: n, weights: entries };
  }
  if (kind === "limit") {
    const f = structOf(v, ["period_ledgers", "spending_limit"]);
    const limit = i128Of(f?.[1]);
    const period = u32Of(f?.[0]);
    return limit === undefined || period === undefined
      ? undefined
      : { kind, limit, periodLedgers: period };
  }
  const terms = readOrderParams(v);
  return terms === undefined ? undefined : { kind: "order", ...terms };
}

/** The account's own context rule struct, which a policy setter is handed and trusts. */
export function ruleArgumentOf(v: xdr.ScVal | undefined): RuleArgument | undefined {
  const f = structOf(v, [
    "context_type",
    "id",
    "name",
    "policies",
    "policy_ids",
    "signer_ids",
    "signers",
    "valid_until",
  ]);
  if (!f) return undefined;
  const [contextType, id, name, policies, policyIds, signerIds, signers, validUntil] = f as [
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
  ];
  const rule = u32Of(id);
  const scope = scopeOf(contextType);
  const nameHex = nameHexOf(name);
  const until = optionalLedgerOf(validUntil);
  const signerList = listOf(signers, signerOf);
  const signerIdList = listOf(signerIds, u32Of);
  const policyList = listOf(policies, addressOf);
  const policyIdList = listOf(policyIds, u32Of);
  if (
    rule === undefined ||
    scope === undefined ||
    nameHex === undefined ||
    until === undefined ||
    signerList === undefined ||
    signerIdList === undefined ||
    policyList === undefined ||
    policyIdList === undefined
  ) {
    return undefined;
  }
  return {
    id: rule,
    scope,
    nameHex,
    until,
    signers: signerList,
    signerIds: signerIdList,
    policies: policyList,
    policyIds: policyIdList,
  };
}

/** The call an `execute` declares: its target, function and arguments. */
export interface DeclaredCall {
  readonly target: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
}

export function declaredCallOf(args: readonly xdr.ScVal[]): DeclaredCall | undefined {
  if (args.length !== 3) return undefined;
  const target = addressOf(args[0]);
  const fn = symbolOf(args[1]);
  const inner = itemsOf(args[2]);
  return target === undefined || fn === undefined || !inner
    ? undefined
    : { target, fn, args: inner };
}
