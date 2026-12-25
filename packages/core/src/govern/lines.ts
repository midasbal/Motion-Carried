import { Address, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { addressCredentials } from "../accounts/proposal.js";
import { pinnedContract } from "../accounts/registry.js";
import { toHex } from "../bytes.js";
import { TESTNET } from "../network.js";
import { standingOrderPolicy } from "../orders/pin.js";

/**
 * What a signature changes about the treasury itself, as the lines the independent Rust checker
 * reads the same way (`governance-entry` for a smart account entry, `governance-classic` for a
 * classic transaction). The decode that people read says what these changes mean; these lines are
 * what the two programs compare, one item for each call or operation that is not a payment, so a
 * change one of them reads differently from the other is a stop.
 *
 * Items are joined with `;` in tree order (depth first), or `-` when there are none. Fields of an
 * item are joined with `|`, lists with `,`. An item that starts with `notread` is a call or
 * operation this reading does not know: a function or a contract it has no shape for, or arguments
 * that are not the shape the contract declares. It is never an agreement.
 *
 * Smart account entry, on the entry's own account:
 *   add-signer|<rule>|<signer>                      add_signer(rule, signer)
 *   add-signers|<rule>|<signer>,<signer>            batch_add_signer(rule, signers)
 *   remove-signer|<rule>|<signer id>                remove_signer(rule, signer id)
 *   set-expiry|<rule>|<ledger or ->                 update_context_rule_valid_until(rule, until)
 *   rename-rule|<rule>|<name hex>                   update_context_rule_name(rule, name)
 *   remove-rule|<rule>                              remove_context_rule(rule)
 *   add-rule|<scope>|<name hex>|<until or ->|<signers or ->|<policies or ->
 *   add-policy|<rule>|<policy>|<params>             add_policy(rule, policy, params)
 *   remove-policy|<rule>|<policy id>                remove_policy(rule, policy id)
 *   set-threshold|<policy>|<n>|<account>|<rule>     execute(policy, set_threshold, [n, rule, account])
 *   set-limit|<policy>|<amount>|<account>|<rule>    execute(policy, set_spending_limit, [..])
 * Everything else: `notread|<contract>|<function>`, or `notread|host|create` for a contract
 * creation. The call that an `execute` declares is also made under it as a sub-invocation; that one
 * sub-invocation is not reported twice. A transfer or batch transfer of three arguments on another
 * contract is a payment and is not an item.
 *
 * A signer is `del:<address>` or `ext:<verifier>:<key hex>`; a scope is `default`, `call:<contract>`,
 * `create:<hash hex>` or `ref:<owner>:<tag hex>`; the parameters of the four policies the product
 * pins are `threshold:<n>`, `weighted:<n>:<signer>=<weight>+...`, `limit:<amount>:<period ledgers>`
 * and `order:<payee>:<amount>:<period seconds>:<payments>:<first due>`.
 *
 * Classic transaction, in order, without payments and account creations:
 *   set-options|<source or ->|inflation:<id or ->|clear:<n or ->|set:<n or ->|master:<n or ->|low:<n or ->|med:<n or ->|high:<n or ->|home:<hex or ->|signer:<key>:<weight> or signer:->
 *   bump-sequence|<source or ->|<sequence number>
 *   notread|op|<operation name in lower case>
 */

type Kind = "threshold" | "weighted" | "limit" | "order";

function kindOf(policy: string): Kind | undefined {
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

const textOf = (v: { readonly bytes: Uint8Array }): string => new TextDecoder().decode(v.bytes);

const STRICT = new TextDecoder("utf-8", { fatal: true });

/** A symbol's text; a symbol that is not valid UTF-8 is not one this reading knows. */
function symbol(v: xdr.ScVal | undefined): string | undefined {
  if (v?.type !== "scvSymbol") return undefined;
  try {
    return STRICT.decode(v.sym.bytes);
  } catch {
    return undefined;
  }
}

const items = (v: xdr.ScVal | undefined): readonly xdr.ScVal[] | undefined =>
  v?.type === "scvVec" ? (v.vec ?? undefined) : undefined;

const u32 = (v: xdr.ScVal | undefined): string | undefined =>
  v?.type === "scvU32" ? String(v.value) : undefined;

const u64 = (v: xdr.ScVal | undefined): string | undefined =>
  v?.type === "scvU64" ? String(scValToNative(v)) : undefined;

const i128 = (v: xdr.ScVal | undefined): string | undefined =>
  v?.type === "scvI128" ? String(scValToNative(v)) : undefined;

function address(v: xdr.ScVal | undefined): string | undefined {
  if (v?.type !== "scvAddress") return undefined;
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return undefined;
  }
}

const nameHex = (v: xdr.ScVal | undefined): string | undefined =>
  v?.type === "scvString" ? toHex(v.str.bytes) : undefined;

const until = (v: xdr.ScVal | undefined): string | undefined =>
  v?.type === "scvVoid" ? "-" : u32(v);

/** A contract enum value: the variant's name, then its payload. */
function variant(v: xdr.ScVal | undefined): [string, readonly xdr.ScVal[]] | undefined {
  const l = items(v);
  const name = symbol(l?.[0]);
  return l && name !== undefined ? [name, l.slice(1)] : undefined;
}

/** A contract struct: exactly these symbol keys, each once; the values in the order asked. */
function fields(v: xdr.ScVal | undefined, names: readonly string[]): xdr.ScVal[] | undefined {
  if (v?.type !== "scvMap" || !v.map || v.map.length !== names.length) return undefined;
  const out: (xdr.ScVal | undefined)[] = names.map(() => undefined);
  for (const e of v.map) {
    const key = symbol(e.key);
    const at = key === undefined ? -1 : names.indexOf(key);
    if (at === -1 || out[at] !== undefined) return undefined;
    out[at] = e.val;
  }
  return out.every((x) => x !== undefined) ? (out as xdr.ScVal[]) : undefined;
}

function signer(v: xdr.ScVal | undefined): string | undefined {
  const parts = variant(v);
  if (!parts) return undefined;
  const [name, rest] = parts;
  if (name === "Delegated" && rest.length === 1) {
    const a = address(rest[0]);
    return a === undefined ? undefined : `del:${a}`;
  }
  const key = rest[1];
  if (name === "External" && rest.length === 2 && key?.type === "scvBytes") {
    const a = address(rest[0]);
    return a === undefined ? undefined : `ext:${a}:${toHex(key.bytes.value)}`;
  }
  return undefined;
}

/** Each item read one by one and joined with `,`; `-` for an empty list; undefined if any is unreadable. */
function joined(
  v: xdr.ScVal | undefined,
  one: (x: xdr.ScVal) => string | undefined,
): string | undefined {
  const l = items(v);
  if (!l) return undefined;
  if (l.length === 0) return "-";
  const parts = l.map(one);
  return parts.every((p) => p !== undefined) ? parts.join(",") : undefined;
}

function scope(v: xdr.ScVal | undefined): string | undefined {
  const parts = variant(v);
  if (!parts) return undefined;
  const [name, rest] = parts;
  if (name === "Default" && rest.length === 0) return "default";
  if (name === "CallContract" && rest.length === 1) {
    const a = address(rest[0]);
    return a === undefined ? undefined : `call:${a}`;
  }
  const hash = rest[0];
  if (name === "CreateContract" && rest.length === 1 && hash?.type === "scvBytes") {
    return hash.bytes.value.length === 32 ? `create:${toHex(hash.bytes.value)}` : undefined;
  }
  if (name === "CreateContractExternalRef" && rest.length === 2) {
    const a = address(rest[0]);
    const tag = nameHex(rest[1]);
    return a === undefined || tag === undefined ? undefined : `ref:${a}:${tag}`;
  }
  return undefined;
}

/** The install parameters of one of the four policies, by that policy's own declared fields. */
function params(kind: Kind, v: xdr.ScVal | undefined): string | undefined {
  if (kind === "threshold") {
    const f = fields(v, ["threshold"]);
    const n = u32(f?.[0]);
    return n === undefined ? undefined : `threshold:${n}`;
  }
  if (kind === "weighted") {
    const f = fields(v, ["signer_weights", "threshold"]);
    const weights = f?.[0];
    const n = u32(f?.[1]);
    if (weights?.type !== "scvMap" || n === undefined) return undefined;
    const parts = (weights.map ?? []).map((e) => {
      const s = signer(e.key);
      const w = u32(e.val);
      return s === undefined || w === undefined ? undefined : `${s}=${w}`;
    });
    if (!parts.every((p) => p !== undefined)) return undefined;
    return `weighted:${n}:${parts.length === 0 ? "-" : parts.join("+")}`;
  }
  if (kind === "limit") {
    const f = fields(v, ["period_ledgers", "spending_limit"]);
    const limit = i128(f?.[1]);
    const period = u32(f?.[0]);
    return limit === undefined || period === undefined ? undefined : `limit:${limit}:${period}`;
  }
  const f = fields(v, ["amount", "first_due", "payee", "payments", "period_seconds"]);
  if (!f) return undefined;
  const [amount, firstDue, payee, payments, period] = [
    i128(f[0]),
    u64(f[1]),
    address(f[2]),
    u32(f[3]),
    u64(f[4]),
  ];
  return [amount, firstDue, payee, payments, period].some((x) => x === undefined)
    ? undefined
    : `order:${payee}:${amount}:${period}:${payments}:${firstDue}`;
}

/** `<policy>=<params>` for each entry of the map `add_context_rule` takes; `-` when empty. */
function policies(v: xdr.ScVal | undefined): string | undefined {
  if (v?.type !== "scvMap") return undefined;
  const map = v.map ?? [];
  if (map.length === 0) return "-";
  const parts = map.map((e) => {
    const policy = address(e.key);
    const kind = policy === undefined ? undefined : kindOf(policy);
    const p = kind === undefined ? undefined : params(kind, e.val);
    return p === undefined ? undefined : `${policy}=${p}`;
  });
  return parts.every((p) => p !== undefined) ? parts.join(",") : undefined;
}

/** The account's own context rule struct, which a policy setter is handed and trusts. */
function rule(v: xdr.ScVal | undefined): string | undefined {
  const f = fields(v, [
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
  const [contextType, id, name, pols, policyIds, signerIds, signers, validUntil] = f as [
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
    xdr.ScVal,
  ];
  const parts = [
    u32(id),
    scope(contextType),
    nameHex(name),
    until(validUntil),
    joined(signers, signer),
    joined(signerIds, u32),
    joined(pols, address),
    joined(policyIds, u32),
  ];
  return parts.every((p) => p !== undefined) ? `rule:${parts.join(":")}` : undefined;
}

interface Declared {
  readonly target: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
}

/** The call an `execute` declares: its target, function and arguments. */
function declared(args: readonly xdr.ScVal[]): Declared | undefined {
  if (args.length !== 3) return undefined;
  const target = address(args[0]);
  const fn = symbol(args[1]);
  const inner = items(args[2]);
  return target === undefined || fn === undefined || !inner
    ? undefined
    : { target, fn, args: inner };
}

function accountItem(fn: string, a: readonly xdr.ScVal[]): string | undefined {
  const all = (...x: (string | undefined)[]): string[] | undefined =>
    x.every((p) => p !== undefined) ? (x as string[]) : undefined;
  let p: string[] | undefined;
  switch (fn) {
    case "add_signer":
      p = a.length === 2 ? all(u32(a[0]), signer(a[1])) : undefined;
      return p && `add-signer|${p[0]}|${p[1]}`;
    case "batch_add_signer":
      p = a.length === 2 ? all(u32(a[0]), joined(a[1], signer)) : undefined;
      return p && `add-signers|${p[0]}|${p[1]}`;
    case "remove_signer":
      p = a.length === 2 ? all(u32(a[0]), u32(a[1])) : undefined;
      return p && `remove-signer|${p[0]}|${p[1]}`;
    case "update_context_rule_valid_until":
      p = a.length === 2 ? all(u32(a[0]), until(a[1])) : undefined;
      return p && `set-expiry|${p[0]}|${p[1]}`;
    case "update_context_rule_name":
      p = a.length === 2 ? all(u32(a[0]), nameHex(a[1])) : undefined;
      return p && `rename-rule|${p[0]}|${p[1]}`;
    case "remove_context_rule":
      p = a.length === 1 ? all(u32(a[0])) : undefined;
      return p && `remove-rule|${p[0]}`;
    case "add_context_rule":
      p =
        a.length === 5
          ? all(scope(a[0]), nameHex(a[1]), until(a[2]), joined(a[3], signer), policies(a[4]))
          : undefined;
      return p && `add-rule|${p.join("|")}`;
    case "add_policy": {
      const policy = a.length === 3 ? address(a[1]) : undefined;
      const kind = policy === undefined ? undefined : kindOf(policy);
      p = kind === undefined ? undefined : all(u32(a[0]), params(kind, a[2]));
      return p && `add-policy|${p[0]}|${policy}|${p[1]}`;
    }
    case "remove_policy":
      p = a.length === 2 ? all(u32(a[0]), u32(a[1])) : undefined;
      return p && `remove-policy|${p[0]}|${p[1]}`;
    case "execute": {
      const d = declared(a);
      const kind = d === undefined ? undefined : kindOf(d.target);
      if (!d || kind === undefined || d.args.length !== 3) return undefined;
      if ((kind === "threshold" || kind === "weighted") && d.fn === "set_threshold") {
        p = all(u32(d.args[0]), address(d.args[2]), rule(d.args[1]));
        return p && `set-threshold|${d.target}|${p.join("|")}`;
      }
      if (kind === "limit" && d.fn === "set_spending_limit") {
        p = all(i128(d.args[0]), address(d.args[2]), rule(d.args[1]));
        return p && `set-limit|${d.target}|${p.join("|")}`;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

const sameArgs = (a: readonly xdr.ScVal[], b: readonly xdr.ScVal[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => x.toXDR("base64") === (b[i] as xdr.ScVal).toXDR("base64"));

/** The call an invocation makes, or undefined for a contract creation. */
function callOf(
  inv: xdr.SorobanAuthorizedInvocation,
): { contract: string; fn: string; args: readonly xdr.ScVal[] } | undefined {
  const f = inv.function;
  if (f.type !== "sorobanAuthorizedFunctionTypeContractFn") return undefined;
  const c = f.contractFn;
  return {
    contract: Address.fromScAddress(c.contractAddress).toString(),
    fn: textOf(c.functionName),
    args: c.args,
  };
}

function visit(
  inv: xdr.SorobanAuthorizedInvocation,
  account: string,
  covered: boolean,
  out: string[],
): void {
  let inner: Declared | undefined;
  const c = callOf(inv);
  if (c) {
    const payment =
      c.contract !== account &&
      c.args.length === 3 &&
      (c.fn === "transfer" || c.fn === "batch_transfer");
    if (!covered && !payment) {
      const item = c.contract === account ? accountItem(c.fn, c.args) : undefined;
      out.push(item ?? `notread|${c.contract}|${c.fn}`);
    }
    if (c.contract === account && c.fn === "execute") inner = declared(c.args);
  } else if (!covered) {
    out.push("notread|host|create");
  }
  let spent = false;
  for (const child of inv.subInvocations) {
    const k = callOf(child);
    const same: boolean =
      !spent &&
      inner !== undefined &&
      k !== undefined &&
      k.contract === inner.target &&
      k.fn === inner.fn &&
      sameArgs(k.args, inner.args);
    spent ||= same;
    visit(child, account, same, out);
  }
}

/** The line for a smart account entry; throws when the entry names no account (the checker answers an error then). */
export function governanceOfEntry(entryBase64: string): string {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(entryBase64, "base64");
  const cred = addressCredentials(entry);
  if (!cred) throw new Error("these credentials name no account");
  const account = Address.fromScAddress(cred.address).toString();
  const out: string[] = [];
  visit(entry.rootInvocation, account, false, out);
  return out.length === 0 ? "-" : out.join(";");
}

const optional = (n: number | undefined | null): string =>
  n === undefined || n === null ? "-" : String(n);

function muxedText(m: xdr.MuxedAccount): string {
  if (m.type === "keyTypeEd25519") return StrKey.encodeEd25519PublicKey(m.ed25519.value);
  return StrKey.encodeMed25519PublicKey(m.med25519.toXDR());
}

function signerKeyText(k: xdr.SignerKey): string {
  switch (k.type) {
    case "signerKeyTypeEd25519":
      return StrKey.encodeEd25519PublicKey(k.ed25519.value);
    case "signerKeyTypePreAuthTx":
      return StrKey.encodePreAuthTx(k.preAuthTx.value);
    case "signerKeyTypeHashX":
      return StrKey.encodeSha256Hash(k.hashX.value);
    case "signerKeyTypeEd25519SignedPayload":
      return StrKey.encodeSignedPayload(k.ed25519SignedPayload.toXDR());
  }
}

function operationItem(op: xdr.Operation): string | undefined {
  const body = op.body;
  if (body.type === "payment" || body.type === "createAccount") return undefined;
  const from = op.sourceAccount ? muxedText(op.sourceAccount) : "-";
  if (body.type === "setOptions") {
    const s = body.setOptionsOp;
    const g = s.signer;
    return [
      "set-options",
      from,
      `inflation:${s.inflationDest ? StrKey.encodeEd25519PublicKey(s.inflationDest.ed25519.value) : "-"}`,
      `clear:${optional(s.clearFlags)}`,
      `set:${optional(s.setFlags)}`,
      `master:${optional(s.masterWeight)}`,
      `low:${optional(s.lowThreshold)}`,
      `med:${optional(s.medThreshold)}`,
      `high:${optional(s.highThreshold)}`,
      `home:${s.homeDomain ? toHex(s.homeDomain.bytes) : "-"}`,
      g ? `signer:${signerKeyText(g.key)}:${g.weight}` : "signer:-",
    ].join("|");
  }
  if (body.type === "bumpSequence") return `bump-sequence|${from}|${body.bumpSequenceOp.bumpTo}`;
  return `notread|op|${body.type.toLowerCase()}`;
}

/** The line for a classic transaction envelope; throws on an envelope that is not a version 1 transaction. */
export function governanceOfTransaction(envelopeBase64: string): string {
  const env = xdr.TransactionEnvelope.fromXDR(envelopeBase64, "base64");
  if (env.type !== "envelopeTypeTx") throw new Error("only a version 1 transaction is read");
  const out = env.v1.tx.operations.map(operationItem).filter((x): x is string => x !== undefined);
  return out.length === 0 ? "-" : out.join(";");
}
