import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import { approxTime, fullValue, recipient } from "../format.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { describeActAlone } from "./act-alone.js";
import {
  describePolicyCall,
  describeSelfCall,
  finishGovernance,
  isPolicySetter,
  projectRules,
  warnRuleSigners,
} from "./decode-governance.js";
import { declaredCallOf } from "./decode-read.js";
import {
  addr,
  amountOf,
  amountText,
  batchPayees,
  type CallEnv,
  type DecodeContext,
  type DecodedChange,
  type DecodedLine,
  type DecodedOrderChange,
  type DecodedWarning,
  type DecodeKind,
  type Effect,
  isAddressValue,
  ledgerText,
  newPieces,
  type Pieces,
  payeeText,
  show,
  type TokenUnits,
  tokenText,
  tokenValue,
} from "./decode-support.js";
import {
  checkPayoutFits,
  formatUnits,
  NATIVE_UNIT,
  type RuleSpend,
  spendUnderRules,
} from "./headroom.js";
import { checkRecipients, type PayoutLine } from "./payout.js";
import { pinProblem, type WasmHashes } from "./pins.js";
import {
  CONTRACT_CREATION,
  type ContextSummary,
  digestFingerprint,
  type SmartProposal,
  verifySmartProposal,
} from "./proposal.js";
import { BATCH_WASM_HASHES } from "./registry.js";
import { approvalsRequired, hasLimit, type RuleView, requirementText, ruleLabel } from "./rules.js";

/**
 * Plain-language reading of a proposal, computed from the authorization entry the
 * signers will actually approve (never from a description supplied by whoever
 * drafted it). A wallet that shows only the raw invocation can show this next to it.
 *
 * The text names every address, key and hash in full. Calls on the treasury itself are read in
 * decode-governance.ts; this file reads token calls and batch payouts and puts the proposal together.
 */

export type { DecodedValue } from "../format.js";
export type {
  DecodeContext,
  DecodedChange,
  DecodedLine,
  DecodedOrderChange,
  DecodedPayment,
  DecodedWarning,
  DecodeKind,
  Effect,
  PolicyParams,
  RuleArgument,
  TokenUnits,
} from "./decode-support.js";
export { show } from "./decode-support.js";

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

export interface DecodedProposal {
  readonly lines: readonly DecodedLine[];
  readonly warnings: readonly DecodedWarning[];
  /** True when any line is a call that can move any amount or replace the code. */
  readonly hasPower: boolean;
  /** What the calls do to the treasury's rules, in order: the same list the lockout check and the impact preview use. */
  readonly effects: readonly Effect[];
  /** The rules the proposal is approved under, with what each needs. */
  readonly rules: readonly DecodedRule[];
  readonly expiry: DecodedExpiry;
  /** Spending limit check per limited rule, when the live headroom was supplied. */
  readonly headroom: readonly DecodedHeadroom[];
  /** Our own digest fingerprint: what every signer approves, for comparing devices. */
  readonly fingerprint: string;
  readonly walletChecks: readonly WalletCheck[];
  /**
   * Set when the proposal changes the treasury's rules and the live rules were read: one sentence
   * saying who can act alone after the change and now. Decode text only: not hashed, not in a vector.
   */
  readonly actAlone?: string;
}

/** Units of tokens the product knows by name; others are shown in base units with the contract id. */
export const KNOWN_TOKEN_UNITS: TokenUnits = {
  [TESTNET_CONTRACTS.nativeAsset]: NATIVE_UNIT,
};

const APPROVE_FACT =
  "A token approve is refused under a rule that has a spending limit, but it is allowed under any rule without a limit, including the Default rule, and the approved spender can then move funds with transfer_from far beyond the spending limit.";

// ---------------------------------------------------------------- token calls

type Describer = (env: CallEnv) => void;

const describeApprove: Describer = (env) => {
  const a = env.args;
  const from = addr(a[0]);
  const spender = addr(a[1]);
  const amount = amountOf(a[2]);
  const until = a[3] ? Number(scValToNative(a[3])) : Number.NaN;
  const untilText = Number.isNaN(until) ? "an unreadable ledger" : ledgerText(until, env.dctx);
  const howMuch = amountText(env.contract, amount, env.units);
  env.push(
    "power",
    `POWER CALL: approve ${spender} to move up to ${howMuch} from ${from === env.account ? "the treasury" : from} until ${untilText}.${env.under}`,
    [
      fullValue("spender", spender),
      tokenValue(env.contract, env.units),
      fullValue("account", from),
    ],
  );
  env.warn(
    "critical",
    "token-approve-bypasses-limit",
    `Approving a spender lets that address (${spender}) move up to ${howMuch} from the treasury later, with no spending limit applied. Only approve this if you intend to grant that power. The allowance is valid until ${untilText}. ${APPROVE_FACT}${from === env.account ? "" : ` The approval is given from ${from}, which is not the treasury.`}`,
  );
};

const describeTransferFrom: Describer = (env) => {
  const a = env.args;
  const spender = addr(a[0]);
  const from = addr(a[1]);
  const to = addr(a[2]);
  const howMuch = amountText(env.contract, amountOf(a[3]), env.units);
  env.push(
    "power",
    `POWER CALL: ${spender} moves ${howMuch} from ${from} to ${payeeText(to)} using an allowance.${env.under}`,
    [
      fullValue("spender", spender),
      fullValue("account", from),
      recipient(to),
      tokenValue(env.contract, env.units),
    ],
  );
  env.warn(
    "critical",
    "token-transfer-from-bypasses-limit",
    `transfer_from moves ${howMuch} from ${from} to ${to}, spent by ${spender} through an allowance. An allowance is not limited by any spending limit of this treasury. ${APPROVE_FACT}`,
  );
};

/** The contracts the chain says run the pinned batch build, among those the decode was given hashes for. */
function knownBatchContracts(dctx: DecodeContext): string[] {
  const known = (dctx.knownBatchWasmHashes ?? BATCH_WASM_HASHES).map((h) => h.toLowerCase());
  return Object.entries(dctx.wasmHashes ?? {})
    .filter(([, hash]) => known.includes(hash.toLowerCase()))
    .map(([address]) => address);
}

/**
 * Where a payout sends funds: refuses (critically) a destination that loses or loops them, and
 * warns about a contract that must be able to receive. One check for a plain transfer and a batch.
 */
function warnDestinations(
  env: CallEnv,
  token: string,
  lines: readonly PayoutLine[],
  batchContracts: readonly string[],
): void {
  const check = checkRecipients({ account: env.account, token, batchContracts }, lines);
  for (const r of check.refusals) env.warn("critical", "payment-destination", r);
  for (const n of check.notes) {
    if (n.severity === "warning") env.warn("warning", n.code, n.message);
  }
}

const describeTransfer: Describer = (env) => {
  const a = env.args;
  const from = addr(a[0]);
  const known = env.units[env.contract]?.symbol !== undefined;
  const amount = amountOf(a[2]);
  const to = addr(a[1]);
  // A payee that is not an address is a payment nobody can read: it is recorded as `?`, the way
  // the independent checker reads it, and the check then refuses it in one sentence.
  const pays = {
    token: env.contract,
    payee: isAddressValue(a[1]) ? to : "?",
    amount: amount?.toString() ?? "?",
  };
  if (known) {
    const { name, unit } = tokenText(env.contract, env.units);
    env.push(
      "payout",
      `Send ${amount === undefined ? "?" : formatUnits(amount, { ...unit, symbol: name })} to ${payeeText(to)}.${env.under}`,
      [tokenValue(env.contract, env.units), recipient(to)],
      0,
      pays,
    );
  } else {
    const decimals = env.units[env.contract]?.decimals;
    const howMuch =
      amount === undefined
        ? "?"
        : decimals === undefined
          ? `${amount} base units`
          : `${formatUnits(amount, { decimals })} (its base units read with the ${decimals} decimals the token reports)`;
    env.push(
      "other",
      `Call transfer on the unknown token contract ${env.contract}: ${howMuch} to ${payeeText(to)}.${env.under}`,
      [fullValue("token", env.contract, "unknown token"), recipient(to)],
      0,
      pays,
    );
    env.warn(
      "warning",
      "unknown-token-transfer",
      `The contract ${env.contract} is not a token this product recognizes. Its transfer function can do anything, and ${
        decimals === undefined
          ? "the amount is in its own base units"
          : `the amount is read with the ${decimals} decimals the token itself reports`
      }. Do not read this as a payout of a known token.`,
    );
  }
  if (amount !== undefined) {
    warnDestinations(env, env.contract, [{ to, amount }], knownBatchContracts(env.dctx));
  }
  if (from !== env.account) {
    env.warn(
      "warning",
      "transfer-not-from-treasury",
      `This transfer takes funds from ${from}, which is not the treasury (${env.account}).`,
    );
  }
};

interface DeclaredPayment {
  readonly to?: unknown;
  readonly amount?: unknown;
}

/** The payment list of a batch call, or undefined when the argument cannot be read as one. */
function readPayments(v: xdr.ScVal | undefined): readonly DeclaredPayment[] | undefined {
  if (!v) return [];
  try {
    const list = scValToNative(v) as unknown;
    return Array.isArray(list) ? (list as DeclaredPayment[]) : undefined;
  } catch {
    return undefined;
  }
}

const describeBatchTransfer: Describer = (env) => {
  const a = env.args;
  const token = addr(a[0]);
  // What the payments record: a token that is not an address, a list that is not a list and an
  // item without an address for a payee are payments nobody can read, recorded as `?` the way the
  // independent checker reads them, and the check then refuses them in one sentence.
  const paidToken = isAddressValue(a[0]) ? token : "?";
  const payees = batchPayees(a[2]);
  const { name, unit } = tokenText(token, env.units);
  const shown = { ...unit, symbol: name };
  const payments = readPayments(a[2]);
  if (payments === undefined) {
    env.push(
      "payout",
      `Batch payout through ${env.contract}: the payment list cannot be read.${env.under}`,
      [fullValue("contract", env.contract, "batch contract"), tokenValue(token, env.units)],
      0,
      { token: paidToken, payee: "?", amount: "?" },
    );
    return;
  }
  let total = 0n;
  for (const p of payments) if (typeof p.amount === "bigint") total += p.amount;
  env.push(
    "payout",
    `Batch payout through ${env.contract}: ${payments.length} payments of ${name}, ${formatUnits(total, shown)} in total.${env.under}`,
    [fullValue("contract", env.contract, "batch contract"), tokenValue(token, env.units)],
  );
  const lines = payments.map((p, i) => ({
    to: payees?.[i] ?? "?",
    amount: typeof p.amount === "bigint" ? p.amount : 0n,
  }));
  payments.forEach((p, i) => {
    const amount = typeof p.amount === "bigint" ? formatUnits(p.amount, shown) : "?";
    env.push(
      "payout",
      `  ${i + 1}. ${amount} to ${payeeText(payees?.[i] ?? "?")}`,
      [recipient(payees?.[i] ?? "?")],
      0,
      {
        token: paidToken,
        payee: payees?.[i] ?? "?",
        amount: typeof p.amount === "bigint" ? p.amount.toString() : "?",
      },
    );
  });
  warnDestinations(env, token, lines, [env.contract, ...knownBatchContracts(env.dctx)]);
};

const describeUnrecognized: Describer = (env) => {
  env.warn(
    "critical",
    "unrecognized-call",
    `The call ${env.fn} on ${env.contract} is not one this product knows how to read. Read the raw arguments before approving: the proposal's id has to be typed to approve it.`,
  );
  env.push(
    "other",
    `Call ${env.fn} on ${env.contract} with ${env.args.map(show).join(", ") || "no arguments"}.${env.under}`,
    [fullValue("contract", env.contract)],
  );
};

/** The describer for a call on a contract other than the treasury, by its function and shape. */
function tokenDescriber(env: CallEnv): Describer {
  if (isPolicySetter(env.contract, env.fn, env.args)) return describePolicyCall;
  const n = env.args.length;
  if (env.fn === "approve" && n === 4) return describeApprove;
  if (env.fn === "transfer_from" && n === 4) return describeTransferFrom;
  if (env.fn === "transfer" && n === 3) return describeTransfer;
  if (env.fn === "batch_transfer" && n === 3) return describeBatchTransfer;
  return describeUnrecognized;
}

/** True for the calls the independent check reads as payments: a transfer or batch transfer of three arguments on a contract other than the treasury. */
const isPaymentCall = (ctx: ContextSummary, account: string): boolean =>
  ctx.contract !== account &&
  ctx.args.length === 3 &&
  (ctx.function === "transfer" || ctx.function === "batch_transfer");

/**
 * What a call changes when no describer read it as something more specific: nothing for a payment,
 * and for everything else a call this product does not read.
 */
function unreadChange(ctx: ContextSummary, account: string): DecodedChange | undefined {
  if (ctx.contract === CONTRACT_CREATION) return { kind: "not-read-create" };
  if (isPaymentCall(ctx, account)) return undefined;
  return { kind: "not-read", contract: ctx.contract, function: ctx.function };
}

function describeCall(
  ctx: ContextSummary,
  account: string,
  units: TokenUnits,
  into: Pieces,
  dctx: DecodeContext,
  ruleId: number | undefined,
  /** The call an `execute` declares, which the tree also lists under it: read once, on the `execute`. */
  covered = false,
): void {
  let read: DecodedChange | undefined;
  let orders: readonly DecodedOrderChange[] | undefined;
  const first = into.lines.length;
  const env: CallEnv = {
    contract: ctx.contract,
    fn: ctx.function,
    args: ctx.args,
    account,
    units,
    into,
    dctx,
    under: ruleId === undefined ? "" : ` Approved under rule ${ruleId}.`,
    push: (kind: DecodeKind, text, values = [], extraDepth = 0, pays) => {
      into.lines.push({
        depth: ctx.depth + extraDepth,
        kind,
        text,
        ...(values.length > 0 ? { values } : {}),
        ...(pays ? { pays } : {}),
      });
    },
    warn: (severity, code, message) => {
      into.warnings.push({ severity, code, message });
    },
    changes: (change) => {
      read = change;
    },
    orders: (items) => {
      orders = items;
    },
  };
  if (ctx.contract === account) describeSelfCall(env);
  else tokenDescriber(env)(env);
  const change = covered ? undefined : (read ?? unreadChange(ctx, account));
  if (change === undefined && orders === undefined) return;
  const carried = {
    ...(change === undefined ? {} : { change }),
    ...(orders === undefined ? {} : { orders }),
  };
  const line = into.lines[first];
  if (line === undefined) {
    into.lines.push({
      depth: ctx.depth,
      kind: "other",
      text: `Call ${ctx.function} on ${ctx.contract}.`,
      ...carried,
    });
  } else {
    into.lines[first] = { ...line, ...carried };
  }
}

// ---------------------------------------------------------------- batch payouts

interface BatchProblem {
  readonly code: "batch-mismatch" | "batch-token-mismatch";
  readonly message: string;
}

/** One nested call, named in full, for a message about calls nobody listed. */
const callSummary = (c: ContextSummary): string =>
  `${c.function} on ${c.contract} with ${c.args.map(show).join(", ") || "no arguments"}`;

/**
 * Compare a batch call's declared payments and token with the transfers its authorization
 * tree lists: same count, same source, destination and amount, and every transfer runs on the
 * declared token contract. A tree with calls the list does not mention names them.
 */
function batchMismatch(
  batch: ContextSummary,
  children: readonly ContextSummary[],
  account: string,
): BatchProblem | undefined {
  const declared = readPayments(batch.args[2]);
  if (declared === undefined) {
    return {
      code: "batch-mismatch",
      message: "The payment list of the batch call cannot be read.",
    };
  }
  const token = addr(batch.args[0]);
  const actual = children.filter((c) => c.function === "transfer" && c.args.length === 3);
  if (actual.length !== declared.length || actual.length !== children.length) {
    const extras = [
      ...children.filter((c) => !(c.function === "transfer" && c.args.length === 3)),
      ...actual.slice(declared.length),
    ];
    return {
      code: "batch-mismatch",
      message: `The batch call lists ${declared.length} payments but its authorization tree holds ${children.length} nested calls (${actual.length} transfers). They must match.${
        extras.length > 0
          ? ` Nested calls beyond the list: ${extras.map(callSummary).join("; ")}.`
          : ""
      }`,
    };
  }
  for (let i = 0; i < declared.length; i++) {
    const c = actual[i] as ContextSummary;
    const d = declared[i] as DeclaredPayment;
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

/** The hash the chain reported for an address, matching addresses on their text without case. */
function hashFor(address: string, hashes: WasmHashes | undefined): string | undefined {
  if (!hashes) return undefined;
  const key = address.trim().toUpperCase();
  for (const [a, h] of Object.entries(hashes)) if (a.trim().toUpperCase() === key) return h;
  return undefined;
}

/**
 * Say whether the batch contract runs the pinned batch build. The comparison needs the hash the
 * chain reports for it (`wasmHashes`); without it, or with a hash that is not the pinned build, the
 * contract is unverified (critical when the chain's hash is a different build).
 */
function batchIdentity(
  contract: string,
  dctx: DecodeContext,
  mismatch: boolean,
): DecodedWarning | undefined {
  const known = (dctx.knownBatchWasmHashes ?? BATCH_WASM_HASHES).map((h) => h.toLowerCase());
  const hash = hashFor(contract, dctx.wasmHashes)?.toLowerCase();
  if (hash !== undefined && known.includes(hash)) return undefined;
  const base = `Unverified batch contract ${contract}`;
  if (hash !== undefined) {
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

/**
 * Compare the policy and verifier contracts a proposal names with the code the product pinned for
 * them. Needs `wasmHashes`; a pinned contract whose chain code differs is critical, and one that
 * could not be read is a warning. A contract that is not pinned at all is the unknown-policy and
 * unknown-verifier warnings' business.
 */
function pinWarnings(named: Pieces["named"], dctx: DecodeContext): DecodedWarning[] {
  if (dctx.wasmHashes === undefined) return [];
  const out: DecodedWarning[] = [];
  const seen = new Set<string>();
  for (const n of named) {
    const id = `${n.role}:${n.address.toUpperCase()}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const problem = pinProblem(n, dctx.wasmHashes);
    if (!problem || problem.kind === "not-reviewed") continue;
    out.push({
      severity: problem.kind === "changed" ? "critical" : "warning",
      code: problem.kind === "changed" ? "pinned-contract-changed" : "pinned-contract-unchecked",
      message: problem.message,
    });
  }
  return out;
}

/**
 * The token contracts a set of chunks names (what each transfer, approval and batch payout moves)
 * and, given the live rules, the token each spending limit counts: the tokens whose units the
 * decode needs to write their amounts.
 */
export function tokensNamed(
  chunks: readonly SmartProposal[],
  rules: readonly RuleView[] = [],
): string[] {
  const out = new Set<string>();
  for (const chunk of chunks) {
    for (const c of verifySmartProposal(chunk).contexts) {
      if (c.contract === chunk.account) continue;
      if (c.function === "batch_transfer") out.add(addr(c.args[0]));
      else if (["transfer", "transfer_from", "approve"].includes(c.function)) out.add(c.contract);
    }
  }
  for (const r of rules) if (hasLimit(r) && r.scope.kind === "call") out.add(r.scope.contract);
  return [...out];
}

const sameContract = (a: string, b: string): boolean =>
  a.trim().toUpperCase() === b.trim().toUpperCase();

/**
 * A payout approved under a rule with no spending limit while another rule limits the same token
 * skips that limit: the rule ids are the drafter's choice and sit inside the digest. Judged as the
 * linter judges the rules themselves: critical when the unlimited rule is the Default rule or needs
 * no more approvals than the limited one, a warning when it needs more (a deliberate way around).
 */
function warnUnlimitedPayouts(
  spends: readonly RuleSpend[],
  rules: readonly RuleView[] | undefined,
  units: TokenUnits,
  into: Pieces,
): void {
  for (const spend of spends) {
    const used = rules?.find((r) => r.id === spend.ruleId);
    if (!rules || !used || hasLimit(used)) continue;
    const limited = rules.find(
      (r) => hasLimit(r) && r.scope.kind === "call" && sameContract(r.scope.contract, spend.token),
    );
    const limit = limited?.policies.find((p) => p.kind === "spending-limit")?.limit;
    if (!limited || limit === undefined) continue;
    const usedNeeds = approvalsRequired(used);
    const limitedNeeds = approvalsRequired(limited);
    const deliberate =
      used.scope.kind !== "default" &&
      usedNeeds !== null &&
      limitedNeeds !== null &&
      usedNeeds > limitedNeeds;
    const unit = units[spend.token] ?? {};
    into.warnings.push({
      severity: deliberate ? "warning" : "critical",
      code: "payout-under-unlimited-rule",
      message: `This payout of ${formatUnits(spend.amount, unit)} is approved under ${ruleLabel(used)}, which has no spending limit, while ${ruleLabel(limited)} limits the same token to ${formatUnits(limit, unit)} per period. The limit is not applied to this payout. ${
        deliberate
          ? `${ruleLabel(used)} needs more approvals (${usedNeeds}) than the limited rule (${limitedNeeds}): make sure that way around the limit is intended.`
          : `${ruleLabel(used)} needs no more approvals than the limited rule, so its signers can pick it to skip the limit.`
      }`,
    });
  }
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

const sameArguments = (a: readonly xdr.ScVal[], b: readonly xdr.ScVal[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => x.toXDR("base64") === (b[i] as xdr.ScVal).toXDR("base64"));

/**
 * The places in the flat list of calls where the call an `execute` of the treasury declares is
 * made again as the next call under it. The `execute` line says it; that second one is the same
 * call and changes nothing more, so it is read once.
 */
function declaredCallsCovered(
  contexts: readonly ContextSummary[],
  account: string,
): ReadonlySet<number> {
  const covered = new Set<number>();
  contexts.forEach((ctx, i) => {
    if (ctx.contract !== account || ctx.function !== "execute") return;
    const declared = declaredCallOf(ctx.args);
    if (!declared) return;
    for (let j = i + 1; j < contexts.length; j++) {
      const child = contexts[j] as ContextSummary;
      if (child.depth <= ctx.depth) break;
      if (
        child.depth === ctx.depth + 1 &&
        child.contract === declared.target &&
        child.function === declared.fn &&
        sameArguments(child.args, declared.args)
      ) {
        covered.add(j);
        break;
      }
    }
  });
  return covered;
}

/**
 * Describe a proposal. Calls the treasury makes on itself are labelled: ordinary
 * governance (signers, rules, policies) is named plainly, while `execute` and
 * `upgrade` carry a critical warning because no spending limit of the treasury
 * applies to them. With live facts (rules, headroom, ledger) the decode also says what each
 * rule needs, how long the proposal lives, whether the spending limit has room, and whether the
 * changes could lock the treasury out.
 */
export function describeProposal(
  proposal: SmartProposal,
  units: TokenUnits = KNOWN_TOKEN_UNITS,
  dctx: DecodeContext = {},
): DecodedProposal {
  const { contexts } = verifySmartProposal(proposal);
  const into = newPieces();
  const covered = declaredCallsCovered(contexts, proposal.account);
  let skipBelow: number | undefined;
  contexts.forEach((ctx, i) => {
    if (skipBelow !== undefined && ctx.depth > skipBelow) return;
    skipBelow = undefined;
    describeCall(ctx, proposal.account, units, into, dctx, proposal.ruleIds[i], covered.has(i));
    if (ctx.function === "batch_transfer" && ctx.contract !== proposal.account) {
      // The batch line lists every payee; the transfers inside it are checked against that list.
      skipBelow = ctx.depth;
      const children: ContextSummary[] = [];
      const childAt: number[] = [];
      for (let j = i + 1; j < contexts.length && (contexts[j]?.depth ?? 0) > ctx.depth; j++) {
        children.push(contexts[j] as ContextSummary);
        childAt.push(j);
      }
      const mismatch = batchMismatch(ctx, children, proposal.account);
      if (mismatch) {
        into.warnings.push({
          severity: "critical",
          code: mismatch.code,
          message: mismatch.message,
        });
        // When the tree and the list disagree, show everything the treasury would authorize.
        children.forEach((child, k) => {
          describeCall(
            child,
            proposal.account,
            units,
            into,
            dctx,
            proposal.ruleIds[childAt[k] as number],
            covered.has(childAt[k] as number),
          );
        });
      }
      const identity = batchIdentity(ctx.contract, dctx, mismatch !== undefined);
      if (identity) into.warnings.push(identity);
    }
  });

  const rules: DecodedRule[] = [];
  const used = [...new Set(proposal.ruleIds)];
  for (const id of used) {
    const rule = dctx.rules?.find((r) => r.id === id);
    if (!rule) {
      rules.push({ ruleId: id, text: `Rule ${id} (not read from the chain)`, required: null });
      continue;
    }
    rules.push({
      ruleId: id,
      required: approvalsRequired(rule),
      text: `Rule ${id} "${rule.name}" needs ${requirementText(rule)}${hasLimit(rule) ? " and has a spending limit" : ""}.`,
    });
  }
  warnRuleSigners(
    (dctx.rules ?? []).filter((r) => used.includes(r.id)),
    into,
  );
  finishGovernance(dctx, into, proposal.account, units, knownBatchContracts(dctx));
  into.warnings.push(...pinWarnings(into.named, dctx));
  const actAlone =
    into.effects.length > 0 && dctx.rules !== undefined
      ? describeActAlone({
          account: proposal.account,
          before: { ledger: dctx.ledger ?? 0, wasmHash: "", rules: dctx.rules, units },
          after: projectRules(dctx.rules, into.effects),
        }).text
      : undefined;

  const spends = spendUnderRules(contexts, proposal.ruleIds, proposal.account);
  warnUnlimitedPayouts(spends, dctx.rules, units, into);
  const headroom: DecodedHeadroom[] = [];
  for (const spend of spends) {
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
    effects: into.effects,
    rules,
    expiry: describeExpiry(proposal.expiryLedger, dctx.ledger, dctx.ledgerSeconds),
    headroom,
    fingerprint: digestFingerprint(proposal.digest),
    walletChecks: walletChecks(proposal),
    ...(actAlone === undefined ? {} : { actAlone }),
  };
}
