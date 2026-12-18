import { Address, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  checkPayoutFits,
  formatUnits,
  type Headroom,
  spendUnderRules,
  type UnitFormat,
} from "./headroom.js";
import { checkRecipients, describeRecipient } from "./payout.js";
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
  readonly text: string;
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

const short = (a: string): string => `${a.slice(0, 6)}...${a.slice(-4)}`;

function addr(v: xdr.ScVal | undefined): string {
  if (!v) return "(missing)";
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return show(v);
  }
}

/** Compact, honest text for any value: bigints as digits, bytes as hex, long values cut. */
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
  const out = text ?? String(native);
  return out.length > 160 ? `${out.slice(0, 157)}...` : out;
}

function amountOf(v: xdr.ScVal | undefined): bigint | undefined {
  if (!v) return undefined;
  const n = scValToNative(v);
  return typeof n === "bigint" ? n : undefined;
}

function recipientText(to: string): string {
  try {
    const r = describeRecipient(to);
    const base = short(r.base);
    const kind = r.kind === "contract" || r.kind === "muxed-contract" ? "contract " : "";
    return r.muxId === undefined
      ? `${kind}${base}`
      : `${kind}${base} (muxed id ${r.muxId}, the id only labels the payment)`;
  } catch {
    return to;
  }
}

function tokenText(token: string, units: TokenUnits): { name: string; unit: UnitFormat } {
  const unit = units[token];
  return unit
    ? { name: unit.symbol ?? short(token), unit }
    : { name: `token ${short(token)}`, unit: {} };
}

const POWER_EXECUTE =
  "Runs a call as the treasury itself. This can move any amount from the treasury: no spending limit applies to it.";
const POWER_UPGRADE =
  "Replaces the treasury's code. The new code decides who can spend and how much; none of the current rules or limits apply to it afterwards.";

interface Pieces {
  readonly lines: DecodedLine[];
  readonly warnings: DecodedWarning[];
}

const SIGNER_WORDS =
  (verifiers: { ed25519: string; webauthn: string }) =>
  (raw: unknown): string => {
    if (!Array.isArray(raw)) return String(raw);
    if (raw[0] === "Delegated") return `account ${short(String(raw[1]))}`;
    if (raw[0] === "External") {
      const verifier = String(raw[1]);
      const key = raw[2] instanceof Uint8Array ? raw[2] : new Uint8Array(0);
      if (verifier === verifiers.ed25519) return `Ed25519 key ${toHex(key).slice(0, 8)}...`;
      if (verifier === verifiers.webauthn) return `passkey ${toHex(key.slice(0, 4))}...`;
      return `key held by verifier ${short(verifier)}`;
    }
    return "an unreadable signer";
  };

const signerWords = SIGNER_WORDS({
  ed25519: TESTNET_CONTRACTS.ed25519Verifier,
  webauthn: TESTNET_CONTRACTS.webauthnVerifier,
});

function signerText(v: xdr.ScVal | undefined): string {
  if (!v) return "(missing)";
  try {
    return signerWords(scValToNative(v));
  } catch {
    return show(v);
  }
}

function ruleText(id: xdr.ScVal | undefined, dctx: DecodeContext): string {
  if (!id) return "rule ?";
  const n = show(id);
  const rule = dctx.rules?.find((r) => String(r.id) === n);
  return rule ? `rule ${n} "${rule.name}"` : `rule ${n}`;
}

function removedSignerText(
  ruleArg: xdr.ScVal | undefined,
  idArg: xdr.ScVal | undefined,
  dctx: DecodeContext,
): string {
  const idText = idArg ? show(idArg) : "?";
  const rule = dctx.rules?.find((r) => ruleArg && String(r.id) === show(ruleArg));
  const at = rule?.signerIds?.findIndex((x) => String(x) === idText) ?? -1;
  const signer = at >= 0 ? rule?.signers[at] : undefined;
  if (!signer) return `signer number ${idText}`;
  return `signer number ${idText} (${signerWords(
    signer.kind === "delegated"
      ? ["Delegated", signer.address]
      : ["External", signer.verifier, signer.keyData],
  )})`;
}

const KNOWN_POLICIES: Readonly<Record<string, string>> = {
  [TESTNET_CONTRACTS.thresholdPolicy]: "approval threshold",
  [TESTNET_CONTRACTS.weightedThresholdPolicy]: "weighted approval threshold",
  [TESTNET_CONTRACTS.spendingLimitPolicy]: "spending limit",
};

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
  const push = (kind: DecodeKind, text: string): void => {
    into.lines.push({ depth, kind, text });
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
        push("power", `POWER CALL: replace the treasury's code with ${hash}.${under}`);
        into.warnings.push({
          severity: "critical",
          code: "upgrade-replaces-code",
          message: `${POWER_UPGRADE} New code hash: ${hash}.`,
        });
        return;
      }
      case "add_signer":
        push("governance", `Add signer ${signerText(a[1])} to ${ruleText(a[0], dctx)}.${under}`);
        return;
      case "batch_add_signer": {
        let list = "several signers";
        try {
          const items = a[1] ? (scValToNative(a[1]) as unknown[]) : [];
          list = items.map((x) => signerWords(x)).join(", ");
        } catch {
          // keep the generic wording
        }
        push("governance", `Add signers ${list} to ${ruleText(a[0], dctx)}.${under}`);
        return;
      }
      case "remove_signer":
        push(
          "governance",
          `Remove ${removedSignerText(a[0], a[1], dctx)} from ${ruleText(a[0], dctx)}.${under}`,
        );
        return;
      case "add_policy":
        push(
          "governance",
          `Add ${KNOWN_POLICIES[addr(a[1])] ?? "policy"} ${short(addr(a[1]))} to ${ruleText(a[0], dctx)}.${under}`,
        );
        return;
      case "remove_policy":
        push(
          "governance",
          `Remove policy number ${a[1] ? show(a[1]) : "?"} from ${ruleText(a[0], dctx)}.${under}`,
        );
        return;
      case "add_context_rule":
        push("governance", `Add a new rule named ${a[1] ? show(a[1]) : "(unnamed)"}.${under}`);
        return;
      case "remove_context_rule":
        push("governance", `Remove ${ruleText(a[0], dctx)}.${under}`);
        return;
      case "update_context_rule_name":
        push("governance", `Rename ${ruleText(a[0], dctx)} to ${a[1] ? show(a[1]) : "?"}.${under}`);
        return;
      case "update_context_rule_valid_until":
        push(
          "governance",
          `Change the expiry of ${ruleText(a[0], dctx)} to ledger ${a[1] ? show(a[1]) : "?"}.${under}`,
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
  if (fn === "transfer" && a.length === 3) {
    const { name, unit } = tokenText(ctx.contract, units);
    const amount = amountOf(a[2]);
    push(
      "payout",
      `Send ${amount === undefined ? "?" : formatUnits(amount, unit.symbol ? unit : { symbol: name })} to ${recipientText(addr(a[1]))}.${under}`,
    );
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
    );
    const lines = payments.map((p) => ({
      to: String(p.to),
      amount: typeof p.amount === "bigint" ? p.amount : 0n,
    }));
    payments.forEach((p, i) => {
      const amount = typeof p.amount === "bigint" ? formatUnits(p.amount, shown) : "?";
      push("payout", `  ${i + 1}. ${amount} to ${recipientText(String(p.to))}`);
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
  );
}

/** Compare a batch call's declared payments with the transfers its authorization tree lists. */
function batchMismatch(
  batch: ContextSummary,
  children: readonly ContextSummary[],
  account: string,
): string | undefined {
  let declared: { to?: unknown; amount?: unknown }[] = [];
  try {
    declared = batch.args[2] ? (scValToNative(batch.args[2]) as typeof declared) : [];
  } catch {
    return "The payment list of the batch call cannot be read.";
  }
  const actual = children.filter((c) => c.function === "transfer" && c.args.length === 3);
  if (actual.length !== declared.length || actual.length !== children.length) {
    return `The batch call lists ${declared.length} payments but its authorization tree holds ${children.length} nested calls (${actual.length} transfers). They must match.`;
  }
  for (let i = 0; i < declared.length; i++) {
    const c = actual[i] as ContextSummary;
    const d = declared[i] as { to?: unknown; amount?: unknown };
    const same =
      addr(c.args[0]) === account &&
      addr(c.args[1]) === String(d.to) &&
      amountOf(c.args[2]) === d.amount;
    if (!same)
      return `Payment ${i + 1} of the batch call differs from the transfer the treasury authorizes.`;
  }
  return undefined;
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

const approxTime = (seconds: number): string => {
  if (seconds < 90) return "about a minute";
  if (seconds < 5400) return `about ${Math.round(seconds / 60)} minutes`;
  if (seconds < 172800) return `about ${(seconds / 3600).toFixed(1)} hours`;
  return `about ${(seconds / 86400).toFixed(1)} days`;
};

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
        into.warnings.push({ severity: "critical", code: "batch-mismatch", message: mismatch });
      }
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
