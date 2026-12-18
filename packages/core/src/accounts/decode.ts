import { Address, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import {
  approxTime,
  type DecodedValue,
  fullValue,
  recipient,
  recipientText,
  short,
} from "../format.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  checkPayoutFits,
  formatUnits,
  type Headroom,
  spendUnderRules,
  type UnitFormat,
} from "./headroom.js";
import { checkRecipients } from "./payout.js";
import {
  type ContextSummary,
  digestFingerprint,
  type SmartProposal,
  verifySmartProposal,
} from "./proposal.js";
import { approvalsRequired, hasLimit, type RuleView } from "./rules.js";

/**
 * Plain-language reading of a proposal, computed from the authorization entry the
 * signers will actually approve (never from a description supplied by whoever
 * drafted it). A wallet that shows only the raw invocation can show this next to it.
 */

export type { DecodedValue } from "../format.js";

export type DecodeKind = "payout" | "governance" | "power" | "other";

export interface DecodedWarning {
  /** `critical` means the call has no limit of this treasury's own; show it before anything else. */
  readonly severity: "critical" | "warning";
  readonly code: string;
  readonly message: string;
}

export interface DecodedLine {
  readonly depth: number;
  readonly kind: DecodeKind;
  /** Display text. Addresses may be abbreviated here; `values` carries them in full. */
  readonly text: string;
  /** Every address, key or hash the text abbreviates or names, in full. */
  readonly values?: readonly DecodedValue[];
}

/** One value a signing screen shows, in the format that screen uses. */
export interface WalletCheckField {
  readonly name: string;
  readonly value: string;
}

/**
 * What a signer will see on the device that signs, so the two screens can be compared.
 * `shows` is a sentence for the person; `fields` carry the full values exactly as the
 * wallet formats them.
 */
export interface WalletCheck {
  readonly wallet: "varial" | "passkey" | "key-tool";
  readonly title: string;
  readonly shows: string;
  readonly fields: readonly WalletCheckField[];
}

export interface DecodedRule {
  readonly ruleId: number;
  /** Name and approvals when the live rule is known. */
  readonly text: string;
  readonly required: number | null;
}

export interface DecodedExpiry {
  readonly ledger: number;
  /** Plain sentence: the ledger and, when the current ledger is known, the approximate time left. */
  readonly text: string;
  /** Approximate seconds left, when the current ledger is known. */
  readonly secondsLeft?: number;
}

export interface DecodedHeadroom {
  readonly ruleId: number;
  readonly text: string;
  readonly fits: boolean;
}

/** Live facts the decode can use when the caller has them; everything is optional. */
export interface DecodeContext {
  readonly ledger?: number;
  readonly ledgerSeconds?: number;
  readonly rules?: readonly RuleView[];
  readonly headroom?: Readonly<Record<number, Headroom>>;
  /** Wasm hashes (hex) of batch payout contracts this product trusts. */
  readonly knownBatchWasmHashes?: readonly string[];
  /** Wasm hash (hex) of the code each contract address runs, as read from the chain. */
  readonly batchWasmHashOf?: Readonly<Record<string, string>>;
}

export interface DecodedProposal {
  readonly lines: readonly DecodedLine[];
  readonly warnings: readonly DecodedWarning[];
  /** True when any line is a call that can move any amount or replace the code. */
  readonly hasPower: boolean;
  /** The rules the proposal is approved under, with what each needs. */
  readonly rules: readonly DecodedRule[];
  readonly expiry: DecodedExpiry;
  /** Spending limit check per limited rule, when the live headroom was supplied. */
  readonly headroom: readonly DecodedHeadroom[];
  /** Our own digest fingerprint: what every signer approves, for comparing devices. */
  readonly fingerprint: string;
  readonly walletChecks: readonly WalletCheck[];
}

export type TokenUnits = Readonly<Record<string, UnitFormat>>;

/** Units of tokens the product knows by name; others are shown in base units with the contract id. */
export const KNOWN_TOKEN_UNITS: TokenUnits = {
  [TESTNET_CONTRACTS.nativeAsset]: { symbol: "XLM", decimals: 7 },
};

function addr(v: xdr.ScVal | undefined): string {
  if (!v) return "(missing)";
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return show(v);
  }
}

/** Compact, honest text for any value: bigints as digits, bytes as hex. Never shortened. */
export function show(v: xdr.ScVal): string {
  let native: unknown;
  try {
    native = scValToNative(v);
  } catch {
    return "(unreadable value)";
  }
  const text = JSON.stringify(native, (_k, x: unknown) =>
    typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? toHex(x) : x,
  );
  return text ?? String(native);
}

function amountOf(v: xdr.ScVal | undefined): bigint | undefined {
  if (!v) return undefined;
  const n = scValToNative(v);
  return typeof n === "bigint" ? n : undefined;
}

function tokenText(token: string, units: TokenUnits): { name: string; unit: UnitFormat } {
  const unit = units[token];
  return unit
    ? { name: unit.symbol ?? short(token), unit }
    : { name: `token ${short(token)}`, unit: {} };
}

/** An amount of a token: whole units for a token the product knows, else base units with the contract. */
function amountText(token: string, amount: bigint | undefined, units: TokenUnits): string {
  if (amount === undefined) return "an unreadable amount";
  const unit = units[token];
  return unit ? formatUnits(amount, unit) : `${amount} base units of token ${token}`;
}

const tokenValue = (token: string, units: TokenUnits): DecodedValue =>
  fullValue("token", token, units[token]?.symbol ?? "token");

/** A ledger as a number and, when the current ledger is known, a wait. */
function ledgerText(ledger: number, dctx: DecodeContext): string {
  if (dctx.ledger === undefined) return `ledger ${ledger}`;
  const left = (ledger - dctx.ledger) * (dctx.ledgerSeconds ?? 5);
  return left <= 0
    ? `ledger ${ledger} (already passed)`
    : `ledger ${ledger} (${approxTime(left)} from now)`;
}

const POWER_EXECUTE =
  "Runs a call as the treasury itself. This can move any amount from the treasury: no spending limit applies to it.";
const POWER_UPGRADE =
  "Replaces the treasury's code. The new code decides who can spend and how much; none of the current rules or limits apply to it afterwards.";
const APPROVE_FACT =
  "A token approve is refused under a rule that has a spending limit, but it is allowed under any rule without a limit, including the Default rule, and the approved spender can then move funds with transfer_from far beyond the spending limit.";

interface Pieces {
  readonly lines: DecodedLine[];
  readonly warnings: DecodedWarning[];
}

interface SignerReading {
  readonly text: string;
  readonly value: DecodedValue;
}

/** A signer in full: the whole key or address, so two signers never look alike. */
function readSigner(raw: unknown): SignerReading {
  if (Array.isArray(raw) && raw[0] === "Delegated") {
    const full = String(raw[1]);
    return { text: `account ${full}`, value: fullValue("signer", full, "delegated account") };
  }
  if (Array.isArray(raw) && raw[0] === "External") {
    const verifier = String(raw[1]);
    const key = raw[2] instanceof Uint8Array ? raw[2] : new Uint8Array(0);
    const hex = toHex(key);
    const value = (label: string): DecodedValue => ({
      role: "signer",
      full: hex,
      short: `${hex.slice(0, 8)}...`,
      label,
    });
    if (verifier === TESTNET_CONTRACTS.ed25519Verifier) {
      return { text: `Ed25519 key ${hex}`, value: value("Ed25519 key") };
    }
    if (verifier === TESTNET_CONTRACTS.webauthnVerifier) {
      return { text: `passkey ${hex}`, value: value("passkey") };
    }
    return {
      text: `key ${hex} held by verifier ${verifier}`,
      value: value(`key held by verifier ${verifier}`),
    };
  }
  const text = Array.isArray(raw) ? "an unreadable signer" : String(raw);
  return { text, value: fullValue("signer", text, "unreadable") };
}

function readSignerScVal(v: xdr.ScVal | undefined): SignerReading {
  if (!v) return { text: "(missing)", value: fullValue("signer", "(missing)") };
  try {
    return readSigner(scValToNative(v));
  } catch {
    const text = show(v);
    return { text, value: fullValue("signer", text, "unreadable") };
  }
}

function ruleText(id: xdr.ScVal | undefined, dctx: DecodeContext): string {
  if (!id) return "rule ?";
  const n = show(id);
  const rule = dctx.rules?.find((r) => String(r.id) === n);
  return rule ? `rule ${n} "${rule.name}"` : `rule ${n}`;
}

function removedSigner(
  ruleArg: xdr.ScVal | undefined,
  idArg: xdr.ScVal | undefined,
  dctx: DecodeContext,
): { text: string; values: DecodedValue[] } {
  const idText = idArg ? show(idArg) : "?";
  const rule = dctx.rules?.find((r) => ruleArg && String(r.id) === show(ruleArg));
  const at = rule?.signerIds?.findIndex((x) => String(x) === idText) ?? -1;
  const signer = at >= 0 ? rule?.signers[at] : undefined;
  if (!signer) return { text: `signer number ${idText}`, values: [] };
  const reading = readSigner(
    signer.kind === "delegated"
      ? ["Delegated", signer.address]
      : ["External", signer.verifier, signer.keyData],
  );
  return { text: `signer number ${idText} (${reading.text})`, values: [reading.value] };
}

const KNOWN_POLICIES: Readonly<Record<string, string>> = {
  [TESTNET_CONTRACTS.thresholdPolicy]: "approval threshold",
  [TESTNET_CONTRACTS.weightedThresholdPolicy]: "weighted approval threshold",
  [TESTNET_CONTRACTS.spendingLimitPolicy]: "spending limit",
};

const mapEntries = (v: xdr.ScVal | undefined): readonly xdr.ScMapEntry[] =>
  v?.type === "scvMap" ? (v.map ?? []) : [];

/** The named fields of a contract struct, which is a map keyed by symbols. */
function structFields(v: xdr.ScVal | undefined): Map<string, xdr.ScVal> {
  const out = new Map<string, xdr.ScVal>();
  for (const e of mapEntries(v)) {
    if (e.key.type === "scvSymbol") out.set(e.key.value, e.val);
  }
  return out;
}

interface PolicyReading {
  readonly name: string;
  readonly known: boolean;
  /** What the install parameters mean, in words. */
  readonly params: string;
}

/** Read the install parameters of a policy the way the account stores them (see policy parameters in rules). */
function readPolicy(
  policy: string,
  params: xdr.ScVal | undefined,
  token: string | undefined,
  units: TokenUnits,
  dctx: DecodeContext,
): PolicyReading {
  const name = KNOWN_POLICIES[policy];
  if (!name) {
    return {
      name: `unknown policy ${policy}`,
      known: false,
      params: `parameters ${params ? show(params) : "(none)"}`,
    };
  }
  try {
    const f = structFields(params);
    const threshold = f.get("threshold");
    if (policy === TESTNET_CONTRACTS.thresholdPolicy) {
      return { name, known: true, params: `${threshold ? show(threshold) : "?"} approvals needed` };
    }
    if (policy === TESTNET_CONTRACTS.spendingLimitPolicy) {
      const limit = amountOf(f.get("spending_limit"));
      const period = Number(
        f.get("period_ledgers") ? show(f.get("period_ledgers") as xdr.ScVal) : 0,
      );
      const seconds = period * (dctx.ledgerSeconds ?? 5);
      const amount =
        limit === undefined ? "an unreadable amount" : tokenAmount(token, limit, units);
      return {
        name,
        known: true,
        params: `at most ${amount} per period of ${period} ledgers (${approxTime(seconds)})`,
      };
    }
    const weights = mapEntries(f.get("signer_weights")).map(
      (e) => `${readSignerScVal(e.key).text} weight ${show(e.val)}`,
    );
    return {
      name,
      known: true,
      params: `total weight ${threshold ? show(threshold) : "?"} needed; ${weights.join("; ") || "no signers listed"}`,
    };
  } catch {
    return { name, known: true, params: `parameters ${params ? show(params) : "(none)"}` };
  }
}

/** A limit amount: in the units of the rule's token when known, else in base units. */
function tokenAmount(token: string | undefined, amount: bigint, units: TokenUnits): string {
  return token === undefined ? `${amount} base units` : amountText(token, amount, units);
}

interface NewRule {
  readonly scope: string;
  readonly scopeValues: DecodedValue[];
  readonly isDefault: boolean;
  readonly callToken: string | undefined;
}

/** The `ContextRuleType` argument: Default, CallContract(c), CreateContract(hash) or an external ref. */
function readScope(v: xdr.ScVal | undefined, account: string): NewRule {
  try {
    const raw = v ? (scValToNative(v) as unknown) : undefined;
    if (Array.isArray(raw)) {
      switch (raw[0]) {
        case "Default":
          return {
            scope: "Default: every call that no more specific rule covers",
            scopeValues: [],
            isDefault: true,
            callToken: undefined,
          };
        case "CallContract": {
          const c = String(raw[1]);
          return {
            scope: `only calls to ${c === account ? "the treasury itself" : "contract"} ${c}`,
            scopeValues: [fullValue("contract", c)],
            isDefault: false,
            callToken: c,
          };
        }
        case "CreateContract": {
          const hash = raw[1] instanceof Uint8Array ? toHex(raw[1]) : String(raw[1]);
          return {
            scope: `only creating contracts from code ${hash}`,
            scopeValues: [fullValue("hash", hash)],
            isDefault: false,
            callToken: undefined,
          };
        }
        case "CreateContractExternalRef":
          return {
            scope: `only creating contracts for owner ${String(raw[1])} with tag ${String(raw[2])}`,
            scopeValues: [fullValue("contract", String(raw[1]))],
            isDefault: false,
            callToken: undefined,
          };
      }
    }
  } catch {
    // fall through to the raw text
  }
  return {
    scope: `an unreadable scope ${v ? show(v) : "(missing)"}`,
    scopeValues: [],
    isDefault: false,
    callToken: undefined,
  };
}

/** A rule's last valid ledger: an Option, so void means it never expires. */
function validUntilText(v: xdr.ScVal | undefined, dctx: DecodeContext): string {
  if (!v || v.type === "scvVoid") return "no expiry";
  try {
    return `valid until ${ledgerText(Number(scValToNative(v)), dctx)}`;
  } catch {
    return `valid until ${show(v)}`;
  }
}

function describeCall(
  ctx: ContextSummary,
  account: string,
  units: TokenUnits,
  into: Pieces,
  dctx: DecodeContext,
  ruleId: number | undefined,
): void {
  const depth = ctx.depth;
  const under = ruleId === undefined ? "" : ` Approved under rule ${ruleId}.`;
  const push = (
    kind: DecodeKind,
    text: string,
    values: readonly DecodedValue[] = [],
    extraDepth = 0,
  ): void => {
    into.lines.push({
      depth: depth + extraDepth,
      kind,
      text,
      ...(values.length > 0 ? { values } : {}),
    });
  };
  const a = ctx.args;
  const fn = ctx.function;
  if (ctx.contract === account) {
    switch (fn) {
      case "execute": {
        const target = addr(a[0]);
        const targetFn = a[1] ? show(a[1]).replaceAll('"', "") : "(missing)";
        push(
          "power",
          `POWER CALL: execute ${targetFn} on ${short(target)} as the treasury.${under}`,
          [fullValue("contract", target)],
        );
        into.warnings.push({
          severity: "critical",
          code: "execute-moves-any-amount",
          message: `${POWER_EXECUTE} This proposal runs ${targetFn} on ${target} with arguments ${a[2] ? show(a[2]) : "(none)"}.`,
        });
        return;
      }
      case "upgrade": {
        const hash = a[0] ? show(a[0]).replaceAll('"', "") : "(missing)";
        push("power", `POWER CALL: replace the treasury's code with ${hash}.${under}`, [
          fullValue("hash", hash),
        ]);
        into.warnings.push({
          severity: "critical",
          code: "upgrade-replaces-code",
          message: `${POWER_UPGRADE} New code hash: ${hash}.`,
        });
        return;
      }
      case "add_signer": {
        const s = readSignerScVal(a[1]);
        push("governance", `Add signer ${s.text} to ${ruleText(a[0], dctx)}.${under}`, [s.value]);
        return;
      }
      case "batch_add_signer": {
        let readings: SignerReading[] = [];
        try {
          const items = a[1] ? (scValToNative(a[1]) as unknown[]) : [];
          readings = items.map((x) => readSigner(x));
        } catch {
          // keep the generic wording
        }
        const list =
          readings.length > 0 ? readings.map((r) => r.text).join(", ") : "several signers";
        push(
          "governance",
          `Add signers ${list} to ${ruleText(a[0], dctx)}.${under}`,
          readings.map((r) => r.value),
        );
        return;
      }
      case "remove_signer": {
        const r = removedSigner(a[0], a[1], dctx);
        push("governance", `Remove ${r.text} from ${ruleText(a[0], dctx)}.${under}`, r.values);
        return;
      }
      case "add_policy": {
        const policy = addr(a[1]);
        const rule = dctx.rules?.find((r) => a[0] && String(r.id) === show(a[0]));
        const token = rule?.scope.kind === "call" ? rule.scope.contract : undefined;
        const p = readPolicy(policy, a[2], token, units, dctx);
        push(
          "governance",
          `Add ${p.name}${p.known ? ` ${short(policy)}` : ""} to ${ruleText(a[0], dctx)}: ${p.params}.${under}`,
          [fullValue("policy", policy, p.name)],
        );
        if (!p.known) {
          into.warnings.push({
            severity: "warning",
            code: "unknown-policy",
            message: `The policy ${policy} is not one this product knows how to read. It decides what the rule allows; read its code before approving.`,
          });
        }
        return;
      }
      case "remove_policy":
        push(
          "governance",
          `Remove policy number ${a[1] ? show(a[1]) : "?"} from ${ruleText(a[0], dctx)}.${under}`,
        );
        return;
      case "add_context_rule": {
        const scope = readScope(a[0], account);
        const name = a[1] ? show(a[1]) : "(unnamed)";
        const signers: SignerReading[] = [];
        try {
          for (const s of a[3] ? (scValToNative(a[3]) as unknown[]) : [])
            signers.push(readSigner(s));
        } catch {
          // an unreadable list is shown as no signers and flagged below
        }
        const policies = mapEntries(a[4]);
        push(
          "governance",
          `Add a new rule named ${name}. Scope: ${scope.scope}. ${validUntilText(a[2], dctx)}.${under}`,
          scope.scopeValues,
        );
        for (const s of signers) push("governance", `Signer: ${s.text}`, [s.value], 1);
        if (signers.length === 0) push("governance", "Signers: none", [], 1);
        const readings = policies.map((e) => {
          const policy = addr(e.key);
          return { policy, ...readPolicy(policy, e.val, scope.callToken, units, dctx) };
        });
        for (const r of readings) {
          push(
            "governance",
            `Policy: ${r.name} (${r.policy}): ${r.params}`,
            [fullValue("policy", r.policy, r.name)],
            1,
          );
          if (!r.known) {
            into.warnings.push({
              severity: "warning",
              code: "unknown-policy",
              message: `The policy ${r.policy} is not one this product knows how to read. It decides what the rule allows; read its code before approving.`,
            });
          }
        }
        if (readings.length === 0) push("governance", "Policies: none", [], 1);
        if (scope.isDefault && signers.length > 0 && readings.length === 0) {
          into.warnings.push({
            severity: "critical",
            code: "default-rule-without-policy",
            message: `This rule has the Default scope and no policy, so its signers can authorize any call: it applies to every call that no more specific rule covers, with no approval threshold and no spending limit. Signers: ${signers.map((s) => s.text).join(", ")}.`,
          });
        } else if (scope.isDefault) {
          into.warnings.push({
            severity: "warning",
            code: "default-rule-scope",
            message:
              "This rule has the Default scope: it applies to every call that no more specific rule covers. A token approve is allowed under it unless the rule carries a spending limit.",
          });
        }
        return;
      }
      case "remove_context_rule":
        push("governance", `Remove ${ruleText(a[0], dctx)}.${under}`);
        return;
      case "update_context_rule_name":
        push("governance", `Rename ${ruleText(a[0], dctx)} to ${a[1] ? show(a[1]) : "?"}.${under}`);
        return;
      case "update_context_rule_valid_until":
        push(
          "governance",
          `Change the expiry of ${ruleText(a[0], dctx)}: ${validUntilText(a[1], dctx)}.${under}`,
        );
        return;
      default:
        push(
          "governance",
          `Call ${fn} on the treasury itself with ${a.map(show).join(", ") || "no arguments"}.${under}`,
        );
        return;
    }
  }
  const policyName = KNOWN_POLICIES[ctx.contract];
  if (policyName && (fn === "set_threshold" || fn === "set_spending_limit")) {
    let target = "a rule";
    try {
      const rule = a[1] ? (scValToNative(a[1]) as { id?: unknown; name?: unknown }) : {};
      target = `rule ${String(rule.id)} "${String(rule.name)}"`;
    } catch {
      // keep the generic wording
    }
    const value = a[0] ? show(a[0]) : "?";
    push(
      "governance",
      fn === "set_threshold"
        ? `Change the approvals needed by ${target} to ${value}.${under}`
        : `Change the spending limit of ${target} to ${value} base units per period.${under}`,
    );
    return;
  }
  if (fn === "approve" && a.length === 4) {
    const from = addr(a[0]);
    const spender = addr(a[1]);
    const amount = amountOf(a[2]);
    const until = a[3] ? Number(scValToNative(a[3])) : Number.NaN;
    const untilText = Number.isNaN(until) ? "an unreadable ledger" : ledgerText(until, dctx);
    const howMuch = amountText(ctx.contract, amount, units);
    push(
      "power",
      `POWER CALL: approve ${spender} to move up to ${howMuch} from ${from === account ? "the treasury" : from} until ${untilText}.${under}`,
      [fullValue("spender", spender), tokenValue(ctx.contract, units), fullValue("account", from)],
    );
    into.warnings.push({
      severity: "critical",
      code: "token-approve-bypasses-limit",
      message: `Approving a spender lets that address (${spender}) move up to ${howMuch} from the treasury later, with no spending limit applied. Only approve this if you intend to grant that power. The allowance is valid until ${untilText}. ${APPROVE_FACT}${from === account ? "" : ` The approval is given from ${from}, which is not the treasury.`}`,
    });
    return;
  }
  if (fn === "transfer_from" && a.length === 4) {
    const spender = addr(a[0]);
    const from = addr(a[1]);
    const to = addr(a[2]);
    const howMuch = amountText(ctx.contract, amountOf(a[3]), units);
    push(
      "power",
      `POWER CALL: ${short(spender)} moves ${howMuch} from ${short(from)} to ${recipientText(to)} using an allowance.${under}`,
      [
        fullValue("spender", spender),
        fullValue("account", from),
        recipient(to),
        tokenValue(ctx.contract, units),
      ],
    );
    into.warnings.push({
      severity: "critical",
      code: "token-transfer-from-bypasses-limit",
      message: `transfer_from moves ${howMuch} from ${from} to ${to}, spent by ${spender} through an allowance. An allowance is not limited by any spending limit of this treasury. ${APPROVE_FACT}`,
    });
    return;
  }
  if (fn === "transfer" && a.length === 3) {
    const from = addr(a[0]);
    const known = units[ctx.contract] !== undefined;
    const amount = amountOf(a[2]);
    const to = addr(a[1]);
    if (known) {
      const { name, unit } = tokenText(ctx.contract, units);
      push(
        "payout",
        `Send ${amount === undefined ? "?" : formatUnits(amount, unit.symbol ? unit : { symbol: name })} to ${recipientText(to)}.${under}`,
        [tokenValue(ctx.contract, units), recipient(to)],
      );
    } else {
      push(
        "other",
        `Call transfer on the unknown token contract ${short(ctx.contract)}: ${amount === undefined ? "?" : `${amount} base units`} to ${recipientText(to)}.${under}`,
        [fullValue("token", ctx.contract, "unknown token"), recipient(to)],
      );
      into.warnings.push({
        severity: "warning",
        code: "unknown-token-transfer",
        message: `The contract ${ctx.contract} is not a token this product recognizes. Its transfer function can do anything, and the amount is in its own base units. Do not read this as a payout of a known token.`,
      });
    }
    if (from !== account) {
      into.warnings.push({
        severity: "warning",
        code: "transfer-not-from-treasury",
        message: `This transfer takes funds from ${from}, which is not the treasury (${account}).`,
      });
    }
    return;
  }
  if (fn === "batch_transfer" && a.length === 3) {
    const token = addr(a[0]);
    const { name, unit } = tokenText(token, units);
    const shown = unit.symbol ? unit : { symbol: name };
    const list = a[2] ? (scValToNative(a[2]) as unknown) : [];
    const payments = Array.isArray(list) ? (list as { to?: unknown; amount?: unknown }[]) : [];
    let total = 0n;
    for (const p of payments) if (typeof p.amount === "bigint") total += p.amount;
    push(
      "payout",
      `Batch payout through ${short(ctx.contract)}: ${payments.length} payments of ${name}, ${formatUnits(total, shown)} in total.${under}`,
      [fullValue("contract", ctx.contract, "batch contract"), tokenValue(token, units)],
    );
    const lines = payments.map((p) => ({
      to: String(p.to),
      amount: typeof p.amount === "bigint" ? p.amount : 0n,
    }));
    payments.forEach((p, i) => {
      const amount = typeof p.amount === "bigint" ? formatUnits(p.amount, shown) : "?";
      push("payout", `  ${i + 1}. ${amount} to ${recipientText(String(p.to))}`, [
        recipient(String(p.to)),
      ]);
    });
    const check = checkRecipients({ account, token, batchContracts: [ctx.contract] }, lines);
    for (const r of check.refusals) {
      into.warnings.push({ severity: "critical", code: "payment-destination", message: r });
    }
    for (const n of check.notes) {
      if (n.severity === "warning") {
        into.warnings.push({
          severity: "warning",
          code: "payment-to-contract",
          message: n.message,
        });
      }
    }
    return;
  }
  into.warnings.push({
    severity: "warning",
    code: "unrecognized-call",
    message: `The call ${fn} on ${ctx.contract} is not one this product knows how to read. Read the raw arguments before approving.`,
  });
  push(
    "other",
    `Call ${fn} on ${short(ctx.contract)} with ${a.map(show).join(", ") || "no arguments"}.${under}`,
    [fullValue("contract", ctx.contract)],
  );
}

interface BatchProblem {
  readonly code: "batch-mismatch" | "batch-token-mismatch";
  readonly message: string;
}

/**
 * Compare a batch call's declared payments and token with the transfers its authorization
 * tree lists: same count, same source, destination and amount, and every transfer runs on the
 * declared token contract.
 */
function batchMismatch(
  batch: ContextSummary,
  children: readonly ContextSummary[],
  account: string,
): BatchProblem | undefined {
  let declared: { to?: unknown; amount?: unknown }[] = [];
  try {
    declared = batch.args[2] ? (scValToNative(batch.args[2]) as typeof declared) : [];
  } catch {
    return {
      code: "batch-mismatch",
      message: "The payment list of the batch call cannot be read.",
    };
  }
  const token = addr(batch.args[0]);
  const actual = children.filter((c) => c.function === "transfer" && c.args.length === 3);
  if (actual.length !== declared.length || actual.length !== children.length) {
    return {
      code: "batch-mismatch",
      message: `The batch call lists ${declared.length} payments but its authorization tree holds ${children.length} nested calls (${actual.length} transfers). They must match.`,
    };
  }
  for (let i = 0; i < declared.length; i++) {
    const c = actual[i] as ContextSummary;
    const d = declared[i] as { to?: unknown; amount?: unknown };
    if (c.contract !== token) {
      return {
        code: "batch-token-mismatch",
        message: `Payment ${i + 1} of the batch call is declared in token ${token} but the treasury authorizes a transfer on contract ${c.contract}.`,
      };
    }
    const same =
      addr(c.args[0]) === account &&
      addr(c.args[1]) === String(d.to) &&
      amountOf(c.args[2]) === d.amount;
    if (!same) {
      return {
        code: "batch-mismatch",
        message: `Payment ${i + 1} of the batch call differs from the transfer the treasury authorizes.`,
      };
    }
  }
  return undefined;
}

/** Say whether the batch contract is one of the known batch contracts, by its code hash. */
function batchIdentity(
  contract: string,
  dctx: DecodeContext,
  mismatch: boolean,
): DecodedWarning | undefined {
  const known = (dctx.knownBatchWasmHashes ?? []).map((h) => h.toLowerCase());
  const hash = dctx.batchWasmHashOf?.[contract]?.toLowerCase();
  if (hash !== undefined && known.includes(hash)) return undefined;
  const base = `Unverified batch contract ${contract}`;
  if (hash !== undefined && known.length > 0) {
    return {
      severity: "critical",
      code: "unverified-batch-contract",
      message: `${base}: it runs code ${hash}, which is not a known batch payout contract. It could do something other than the listed payments.`,
    };
  }
  return {
    severity: mismatch ? "critical" : "warning",
    code: "unverified-batch-contract",
    message: `${base}: its code was not checked against the known batch payout contracts. ${
      mismatch
        ? "The transfers the treasury authorizes also differ from the declared payments."
        : "The transfers the treasury authorizes do match the declared token and payments."
    }`,
  };
}

const hexGroups = (hex: string): string => (hex.match(/.{1,4}/g) ?? []).join(" ");

/** Hex the way Varial prints a bytes argument: lowercase with a 0x prefix. */
export const varialHex = (hex: string): string => `0x${hex.toLowerCase()}`;

/** First and last two groups of a value, for reading aloud: 0x0da1 3d44 ... 9fce 44 */
export function shortWalletValue(hex: string): string {
  const g = hexGroups(hex.toLowerCase()).split(" ");
  const last = g.slice(-2).join(" ");
  return `0x${g.slice(0, 2).join(" ")} ... ${last}`;
}

/**
 * The value each kind of signing screen shows for a proposal. Varial (delegated signing)
 * shows the nested check of the treasury with a struct whose `signature_payload` is the
 * payload of the treasury's own entry: that, not our digest, is what a signer can compare.
 * The digest fingerprint is a separate line: it is what an Ed25519 tool or passkey signs.
 */
export function walletChecks(proposal: SmartProposal): WalletCheck[] {
  const payload = varialHex(proposal.payload);
  return [
    {
      wallet: "varial",
      title: "Varial (delegated signer)",
      shows: `Varial will show signature_payload ${shortWalletValue(proposal.payload)} on its Confirm Authorizations screen: check it matches before approving.`,
      fields: [
        { name: "account", value: proposal.account },
        { name: "context_rule_ids", value: `[${proposal.ruleIds.join(", ")}]` },
        { name: "signature_payload", value: payload },
      ],
    },
    {
      wallet: "passkey",
      title: "Passkey",
      shows: `The passkey dialog shows no payment details. It signs the digest ${digestFingerprint(proposal.digest)}: compare that fingerprint with the one on another device.`,
      fields: [{ name: "digest", value: `0x${proposal.digest}` }],
    },
    {
      wallet: "key-tool",
      title: "Key file or command line signer",
      shows: `A signer tool that recomputes the proposal prints the digest fingerprint ${digestFingerprint(proposal.digest)}.`,
      fields: [{ name: "digest", value: `0x${proposal.digest}` }],
    },
  ];
}

/** Expiry as ledgers and, when the current ledger is known, as an approximate wait. */
export function describeExpiry(
  expiryLedger: number,
  currentLedger?: number,
  ledgerSeconds = 5,
): DecodedExpiry {
  if (currentLedger === undefined) {
    return { ledger: expiryLedger, text: `Approvals stop working after ledger ${expiryLedger}.` };
  }
  const left = (expiryLedger - currentLedger) * ledgerSeconds;
  if (left <= 0) {
    return {
      ledger: expiryLedger,
      secondsLeft: 0,
      text: `Expired: ledger ${expiryLedger} has passed (the network is at ledger ${currentLedger}).`,
    };
  }
  return {
    ledger: expiryLedger,
    secondsLeft: left,
    text: `Expires at ledger ${expiryLedger}, ${approxTime(left)} from now (${expiryLedger - currentLedger} ledgers at about ${ledgerSeconds} seconds each).`,
  };
}

/**
 * Describe a proposal. Calls the treasury makes on itself are labelled: ordinary
 * governance (signers, rules, policies) is named plainly, while `execute` and
 * `upgrade` carry a critical warning because no spending limit of the treasury
 * applies to them. With live facts (rules, headroom, ledger) the decode also says what each
 * rule needs, how long the proposal lives and whether the spending limit has room.
 */
export function describeProposal(
  proposal: SmartProposal,
  units: TokenUnits = KNOWN_TOKEN_UNITS,
  dctx: DecodeContext = {},
): DecodedProposal {
  const { contexts } = verifySmartProposal(proposal);
  const into: Pieces = { lines: [], warnings: [] };
  let skipBelow: number | undefined;
  contexts.forEach((ctx, i) => {
    if (skipBelow !== undefined && ctx.depth > skipBelow) return;
    skipBelow = undefined;
    describeCall(ctx, proposal.account, units, into, dctx, proposal.ruleIds[i]);
    if (ctx.function === "batch_transfer" && ctx.contract !== proposal.account) {
      // The batch line lists every payee; the transfers inside it are checked against that list.
      skipBelow = ctx.depth;
      const children = [];
      for (let j = i + 1; j < contexts.length && (contexts[j]?.depth ?? 0) > ctx.depth; j++) {
        children.push(contexts[j] as ContextSummary);
      }
      const mismatch = batchMismatch(ctx, children, proposal.account);
      if (mismatch) {
        into.warnings.push({
          severity: "critical",
          code: mismatch.code,
          message: mismatch.message,
        });
      }
      const identity = batchIdentity(ctx.contract, dctx, mismatch !== undefined);
      if (identity) into.warnings.push(identity);
    }
  });

  const rules: DecodedRule[] = [];
  for (const id of [...new Set(proposal.ruleIds)]) {
    const rule = dctx.rules?.find((r) => r.id === id);
    if (!rule) {
      rules.push({ ruleId: id, text: `Rule ${id} (not read from the chain)`, required: null });
      continue;
    }
    const required = approvalsRequired(rule);
    const need =
      required === null
        ? "approvals decided by a weighted or unknown policy"
        : `${required} of ${rule.signers.length} approvals`;
    rules.push({
      ruleId: id,
      required,
      text: `Rule ${id} "${rule.name}" needs ${need}${hasLimit(rule) ? " and has a spending limit" : ""}.`,
    });
  }

  const headroom: DecodedHeadroom[] = [];
  for (const spend of spendUnderRules(contexts, proposal.ruleIds, proposal.account)) {
    const rule = dctx.rules?.find((r) => r.id === spend.ruleId);
    const room = dctx.headroom?.[spend.ruleId];
    if (!room || (rule && !hasLimit(rule))) continue;
    const unit = units[spend.token] ?? {};
    const fit = checkPayoutFits(room, spend.amount, unit);
    const base = `Rule ${spend.ruleId} limits spending to ${formatUnits(room.limit, unit)} per ${room.periodLedgers} ledgers; ${formatUnits(room.remaining < 0n ? 0n : room.remaining, unit)} is free now and this proposal uses ${formatUnits(spend.amount, unit)}.`;
    headroom.push({
      ruleId: spend.ruleId,
      fits: fit.fits,
      text: fit.fits ? `${base} It fits.` : `${base} ${fit.message}`,
    });
    if (!fit.fits) {
      into.warnings.push({
        severity: "critical",
        code: "exceeds-spending-limit",
        message: fit.message,
      });
    }
  }

  return {
    lines: into.lines,
    warnings: into.warnings,
    hasPower: into.lines.some((l) => l.kind === "power"),
    rules,
    expiry: describeExpiry(proposal.expiryLedger, dctx.ledger, dctx.ledgerSeconds),
    headroom,
    fingerprint: digestFingerprint(proposal.digest),
    walletChecks: walletChecks(proposal),
  };
}
