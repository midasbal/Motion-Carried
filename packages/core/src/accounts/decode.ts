import { Address, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { formatUnits, type UnitFormat } from "./headroom.js";
import { describeRecipient } from "./payout.js";
import { type ContextSummary, type SmartProposal, verifySmartProposal } from "./proposal.js";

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

export interface DecodedProposal {
  readonly lines: readonly DecodedLine[];
  readonly warnings: readonly DecodedWarning[];
  /** True when any line is a call that can move any amount or replace the code. */
  readonly hasPower: boolean;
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

function describeCall(
  ctx: ContextSummary,
  account: string,
  units: TokenUnits,
  into: Pieces,
  depth = ctx.depth,
): void {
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
        push("power", `POWER CALL: execute ${targetFn} on ${short(target)} as the treasury.`);
        into.warnings.push({
          severity: "critical",
          code: "execute-moves-any-amount",
          message: `${POWER_EXECUTE} This proposal runs ${targetFn} on ${target} with arguments ${a[2] ? show(a[2]) : "(none)"}.`,
        });
        return;
      }
      case "upgrade": {
        const hash = a[0] ? show(a[0]).replaceAll('"', "") : "(missing)";
        push("power", `POWER CALL: replace the treasury's code with ${hash}.`);
        into.warnings.push({
          severity: "critical",
          code: "upgrade-replaces-code",
          message: `${POWER_UPGRADE} New code hash: ${hash}.`,
        });
        return;
      }
      case "add_signer":
        push(
          "governance",
          `Add signer ${a[1] ? show(a[1]) : "(missing)"} to rule ${a[0] ? show(a[0]) : "?"}.`,
        );
        return;
      case "batch_add_signer":
        push("governance", `Add several signers to rule ${a[0] ? show(a[0]) : "?"}.`);
        return;
      case "remove_signer":
        push(
          "governance",
          `Remove signer number ${a[1] ? show(a[1]) : "?"} from rule ${a[0] ? show(a[0]) : "?"}.`,
        );
        return;
      case "add_policy":
        push("governance", `Add policy ${addr(a[1])} to rule ${a[0] ? show(a[0]) : "?"}.`);
        return;
      case "remove_policy":
        push(
          "governance",
          `Remove policy number ${a[1] ? show(a[1]) : "?"} from rule ${a[0] ? show(a[0]) : "?"}.`,
        );
        return;
      case "add_context_rule":
        push("governance", `Add a new rule named ${a[1] ? show(a[1]) : "(unnamed)"}.`);
        return;
      case "remove_context_rule":
        push("governance", `Remove rule ${a[0] ? show(a[0]) : "?"}.`);
        return;
      case "update_context_rule_name":
        push("governance", `Rename rule ${a[0] ? show(a[0]) : "?"} to ${a[1] ? show(a[1]) : "?"}.`);
        return;
      case "update_context_rule_valid_until":
        push(
          "governance",
          `Change the expiry of rule ${a[0] ? show(a[0]) : "?"} to ${a[1] ? show(a[1]) : "?"}.`,
        );
        return;
      default:
        push(
          "governance",
          `Call ${fn} on the treasury itself with ${a.map(show).join(", ") || "no arguments"}.`,
        );
        return;
    }
  }
  if (fn === "transfer" && a.length === 3) {
    const { name, unit } = tokenText(ctx.contract, units);
    const amount = amountOf(a[2]);
    push(
      "payout",
      `Send ${amount === undefined ? "?" : formatUnits(amount, unit.symbol ? unit : { symbol: name })} to ${recipientText(addr(a[1]))}.`,
    );
    return;
  }
  if (fn === "batch_transfer" && a.length === 3) {
    const token = addr(a[0]);
    const { name, unit } = tokenText(token, units);
    const list = a[2] ? scValToNative(a[2]) : [];
    const payments = Array.isArray(list) ? list.length : 0;
    let total = 0n;
    if (Array.isArray(list)) {
      for (const p of list as { amount?: unknown }[]) {
        if (typeof p.amount === "bigint") total += p.amount;
      }
    }
    push(
      "payout",
      `Batch payout through ${short(ctx.contract)}: ${payments} payments of ${name}, ${formatUnits(total, unit.symbol ? unit : { symbol: name })} in total.`,
    );
    return;
  }
  into.warnings.push({
    severity: "warning",
    code: "unrecognized-call",
    message: `The call ${fn} on ${ctx.contract} is not one this product knows how to read. Read the raw arguments before approving.`,
  });
  push(
    "other",
    `Call ${fn} on ${short(ctx.contract)} with ${a.map(show).join(", ") || "no arguments"}.`,
  );
}

/**
 * Describe a proposal. Calls the treasury makes on itself are labelled: ordinary
 * governance (signers, rules, policies) is named plainly, while `execute` and
 * `upgrade` carry a critical warning because no spending limit of the treasury
 * applies to them.
 */
export function describeProposal(
  proposal: SmartProposal,
  units: TokenUnits = KNOWN_TOKEN_UNITS,
): DecodedProposal {
  const { contexts } = verifySmartProposal(proposal);
  const into: Pieces = { lines: [], warnings: [] };
  for (const ctx of contexts) {
    // A batch contract's transfers are covered by its own line; list them as detail only.
    describeCall(ctx, proposal.account, units, into);
  }
  return {
    lines: into.lines,
    warnings: into.warnings,
    hasPower: into.lines.some((l) => l.kind === "power"),
  };
}
