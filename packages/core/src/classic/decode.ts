import {
  Address,
  type Asset,
  type LiquidityPoolAsset,
  StrKey,
  type Transaction,
} from "@stellar/stellar-sdk";
import type {
  DecodedChange,
  DecodedLine,
  DecodedPayment,
  DecodedWarning,
  WalletCheck,
} from "../accounts/decode.js";
import { shortWalletValue, show } from "../accounts/decode.js";
import { digestFingerprint } from "../accounts/proposal.js";
import { toHex } from "../bytes.js";
import { approxTime, type DecodedValue, fullValue, recipient, recipientText } from "../format.js";
import { lockoutOf, need, signingWeight } from "./authority.js";
import { describeFee } from "./fee.js";
import { type ClassicProposal, parseClassicProposal } from "./proposal.js";
import {
  type ClassicAccountInfo,
  type ThresholdCategory,
  transactionCategory,
} from "./threshold.js";

/** Live facts the classic decode can use; all optional. */
export interface ClassicDecodeContext {
  /** Unix seconds now, to turn the expiry into a wait. */
  readonly now?: number;
  /** The account as it is now: signers with weights, thresholds, sequence. */
  readonly account?: ClassicAccountInfo & { readonly sequence?: string };
}

export interface DecodedClassic {
  readonly lines: readonly DecodedLine[];
  readonly warnings: readonly DecodedWarning[];
  /** True for operations that can empty the account or change who controls it. */
  readonly hasPower: boolean;
  readonly requirement: {
    readonly category: ThresholdCategory;
    /** Weight needed, when the account was supplied. */
    readonly required: number | null;
    readonly text: string;
  };
  readonly expiry: {
    readonly maxTime: number;
    readonly text: string;
    readonly secondsLeft?: number;
  };
  readonly sequence: { readonly value: string; readonly text: string };
  /** The memo of the transaction. `text` is the memo as shown, or "No memo". */
  readonly memo: { readonly type: string; readonly text: string };
  /** The fee the signed transaction carries, with the likely cost and who pays at execution (never a maximum). */
  readonly fee: { readonly perOperation: string; readonly total: string; readonly text: string };
  /** Our fingerprint of the transaction hash, for comparing devices. */
  readonly fingerprint: string;
  readonly walletChecks: readonly WalletCheck[];
}

const assetName = (a: Asset): string =>
  a.isNative() ? "XLM" : `${a.getCode()} issued by ${a.getIssuer() ?? ""}`;

/** A payment as data: the asset by code and issuer, the destination, the amount in stroops. */
const paid = (asset: Asset | "native", destination: string, amount: string): DecodedPayment => ({
  token:
    asset === "native" || asset.isNative()
      ? "native"
      : `${asset.getCode()}:${asset.getIssuer() ?? ""}`,
  payee: destination,
  amount: toStroops(amount).toString(),
});

/** Decimal amount text with seven places into whole stroops. */
function toStroops(amount: string): bigint {
  const [whole = "0", frac = ""] = amount.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0").slice(0, 7));
}

function fromStroops(n: bigint): string {
  const whole = n / 10_000_000n;
  const frac = (n % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** An amount as the SDK prints it (seven places) without the trailing zeros. */
const amt = (text: string): string => fromStroops(toStroops(text));

/** Time-bound expiry as a date and, when the clock is known, a wait. */
export function describeClassicExpiry(
  maxTime: number,
  now?: number,
): { maxTime: number; text: string; secondsLeft?: number } {
  if (maxTime === 0) {
    return {
      maxTime,
      text: "No expiry: the transaction can be submitted at any time until its sequence number is used.",
    };
  }
  const date = new Date(maxTime * 1000).toISOString().replace(".000Z", "Z");
  if (now === undefined) return { maxTime, text: `Expires at ${date}.` };
  const left = maxTime - now;
  if (left <= 0) return { maxTime, secondsLeft: 0, text: `Expired at ${date}.` };
  return { maxTime, secondsLeft: left, text: `Expires at ${date}, ${approxTime(left)} from now.` };
}

type Op = Transaction["operations"][number];

/** The account flags a setOptions operation can set or clear, by the names the network documents. */
const ACCOUNT_FLAGS: readonly (readonly [number, string])[] = [
  [1, "authorization required"],
  [2, "authorization revocable"],
  [4, "authorization immutable (the flags can never be changed again)"],
  [8, "clawback enabled"],
];

/** Flags as words: `authorization required, clawback enabled`, or `none`. A bit this product does not know is named as a number. */
function flagNames(flags: number | undefined): string {
  if (!flags) return "none";
  const names = ACCOUNT_FLAGS.filter(([bit]) => (flags & bit) !== 0).map(([, name]) => name);
  const known = ACCOUNT_FLAGS.reduce((n, [bit]) => n | bit, 0);
  if ((flags & ~known) !== 0) names.push(`unknown flag bits ${flags & ~known}`);
  return names.join(", ");
}

/**
 * A bump so far from the account's sequence number that it is not a way of revoking one proposal:
 * more than 2^32 above it (the room a whole ledger of new accounts is spaced by), or, when the
 * account is not known, above 2^62 (the top of the range, where the account would have no
 * sequence numbers left).
 */
function bumpIsHuge(bumpTo: string, current: string | undefined): boolean {
  const to = BigInt(bumpTo);
  if (current !== undefined) return to - BigInt(current) > 2n ** 32n;
  return to > 2n ** 62n;
}

function signerKey(s: object): { key: string; type: string } {
  const x = s as Record<string, unknown>;
  if (typeof x.ed25519PublicKey === "string") {
    return { key: x.ed25519PublicKey, type: "ed25519_public_key" };
  }
  if (typeof x.ed25519SignedPayload === "string") {
    return { key: x.ed25519SignedPayload, type: "ed25519_signed_payload" };
  }
  const raw = (x.sha256Hash ?? x.preAuthTx) as Uint8Array | undefined;
  return { key: raw ? toHex(raw) : "", type: x.sha256Hash ? "sha256_hash" : "preauth_tx" };
}

/** The name the second implementation gives an operation it does not read: the kind of operation, in lower case. */
function operationName(type: string): string {
  return (type.startsWith("revoke") ? "revokesponsorship" : type).toLowerCase();
}

/** The signer key of a setOptions operation as the strkey every reading writes it. */
function signerKeyText(s: object): string {
  const x = s as Record<string, unknown>;
  if (typeof x.ed25519PublicKey === "string") return x.ed25519PublicKey;
  if (typeof x.ed25519SignedPayload === "string") return x.ed25519SignedPayload;
  if (x.preAuthTx)
    return StrKey.encodePreAuthTx(x.preAuthTx as Parameters<typeof StrKey.encodePreAuthTx>[0]);
  return StrKey.encodeSha256Hash(x.sha256Hash as Parameters<typeof StrKey.encodeSha256Hash>[0]);
}

/**
 * What an operation changes, as data: nothing for a payment or an account creation (the payments
 * of a transaction are compared on their own), every field of a set-options and of a bump of the
 * sequence number, and for any other operation that it is one this product does not read.
 */
export function classicChangeOf(op: Op): DecodedChange | undefined {
  if (op.type === "payment" || op.type === "createAccount") return undefined;
  const source = op.source === undefined ? {} : { source: op.source };
  if (op.type === "setOptions") {
    return {
      kind: "set-options",
      ...source,
      ...(op.inflationDest === undefined ? {} : { inflation: op.inflationDest }),
      ...(op.clearFlags === undefined ? {} : { clear: op.clearFlags }),
      ...(op.setFlags === undefined ? {} : { set: op.setFlags }),
      ...(op.masterWeight === undefined ? {} : { master: op.masterWeight }),
      ...(op.lowThreshold === undefined ? {} : { low: op.lowThreshold }),
      ...(op.medThreshold === undefined ? {} : { med: op.medThreshold }),
      ...(op.highThreshold === undefined ? {} : { high: op.highThreshold }),
      ...(op.homeDomain === undefined
        ? {}
        : { homeHex: toHex(new TextEncoder().encode(op.homeDomain)) }),
      ...(op.signer === undefined
        ? {}
        : { signer: { key: signerKeyText(op.signer), weight: op.signer.weight as number } }),
    };
  }
  if (op.type === "bumpSequence") return { kind: "bump-sequence", ...source, to: op.bumpTo };
  return { kind: "not-read-operation", name: operationName(op.type) };
}

interface MutableSigner {
  key: string;
  weight: number;
  type: string;
}

interface Sim {
  signers: MutableSigner[];
  thresholds: { low: number; medium: number; high: number };
}

/** Apply the setOptions operations of a transaction to a copy of the account, in order. */
function simulateOptions(ops: readonly Op[], account: ClassicAccountInfo): Sim {
  const sim: Sim = {
    signers: account.signers.map((s) => ({ ...s })),
    thresholds: { ...account.thresholds },
  };
  for (const op of ops) {
    if (op.type !== "setOptions") continue;
    if (op.masterWeight !== undefined) {
      const m = sim.signers.find((s) => s.key === account.id);
      if (m) m.weight = op.masterWeight;
      else
        sim.signers.push({ key: account.id, weight: op.masterWeight, type: "ed25519_public_key" });
    }
    if (op.lowThreshold !== undefined) sim.thresholds.low = op.lowThreshold;
    if (op.medThreshold !== undefined) sim.thresholds.medium = op.medThreshold;
    if (op.highThreshold !== undefined) sim.thresholds.high = op.highThreshold;
    if (op.signer) {
      const { key, type } = signerKey(op.signer);
      const at = sim.signers.findIndex((s) => s.key === key);
      if (op.signer.weight === 0) {
        if (at >= 0) sim.signers.splice(at, 1);
      } else if (at >= 0) {
        (sim.signers[at] as MutableSigner).weight = op.signer.weight as number;
      } else {
        sim.signers.push({ key, weight: op.signer.weight as number, type });
      }
    }
  }
  return sim;
}

/** Both ways a change can lock the account are reported; the second does not hide behind the first. */
function lockoutWarnings(sim: Sim): DecodedWarning[] {
  const lock = lockoutOf(sim.signers, sim.thresholds);
  const out: DecodedWarning[] = [];
  if (lock.payments) {
    out.push({
      severity: "critical",
      code: "classic-locks-payments",
      message: `After this change the signers that can sign add up to weight ${lock.total} but payments need ${need(sim.thresholds.medium)}. Nobody could ever sign a payment from this account again.`,
    });
  }
  if (lock.signers) {
    out.push({
      severity: "critical",
      code: "classic-locks-governance",
      message: `After this change the signers that can sign add up to weight ${lock.total} but changing signers needs ${need(sim.thresholds.high)}. The signer list could never be changed again.`,
    });
  }
  return out;
}

type Pieces = { lines: DecodedLine[]; warnings: DecodedWarning[] };

const issuerValues = (...assets: readonly Asset[]): DecodedValue[] =>
  assets.flatMap((a) =>
    a.isNative() ? [] : [fullValue("asset-issuer", a.getIssuer() ?? "", a.getCode())],
  );

/** A trustline asset, which may be a liquidity pool share instead of an issued asset. */
const lineName = (l: Asset | LiquidityPoolAsset): string =>
  "isNative" in l ? assetName(l as Asset) : "a liquidity pool share";

const lineValues = (l: Asset | LiquidityPoolAsset): DecodedValue[] =>
  "isNative" in l ? issuerValues(l as Asset) : [];

/** Operations that can move or lock funds in ways this product does not describe in full. */
const DANGEROUS: Readonly<Record<string, string>> = {
  invokeHostFunction:
    "A smart contract call made as the treasury account. Depending on the contract it can move any asset the account holds.",
  createClaimableBalance:
    "Moves funds out of the account into a claimable balance that its claimants can take.",
  manageSellOffer: "Offers to sell an asset the account holds on the exchange.",
  manageBuyOffer: "Offers to buy an asset on the exchange, spending what the account holds.",
  createPassiveSellOffer: "Offers to sell an asset the account holds on the exchange.",
  liquidityPoolDeposit: "Moves funds from the account into a liquidity pool.",
  liquidityPoolWithdraw: "Changes what the account holds in a liquidity pool.",
  clawback: "Takes back an asset from another account.",
  allowTrust: "Changes what another account may hold of an asset this account issues.",
  setTrustLineFlags: "Changes what another account may do with an asset this account issues.",
};

/** Every field of an operation as text, for operations this product does not read in detail. */
function plainOperation(op: Op): string {
  const seen = new WeakSet<object>();
  const text = JSON.stringify(
    op,
    function (this: Record<string, unknown>, key: string, value: unknown) {
      const raw = this[key];
      if (typeof raw === "bigint") return raw.toString();
      if (raw instanceof Uint8Array) return toHex(raw);
      if (raw && typeof raw === "object" && "toXDR" in raw && typeof raw.toXDR === "function") {
        try {
          return String((raw as { toXDR(f: string): unknown }).toXDR("base64"));
        } catch {
          return "(unreadable)";
        }
      }
      if (value && typeof value === "object") {
        if (seen.has(value)) return "(repeated)";
        seen.add(value);
      }
      return value;
    },
  );
  return text ?? op.type;
}

function hostFunctionText(op: Op): string {
  try {
    if (op.type !== "invokeHostFunction") return "";
    const f = op.func;
    if (f.type === "hostFunctionTypeInvokeContract") {
      const c = f.invokeContract;
      const args = c.args.map(show).join(", ") || "no arguments";
      return `Call ${c.functionName.toString()} on ${Address.fromScAddress(c.contractAddress).toString()} with ${args}.`;
    }
    return `Host function of type ${f.type}.`;
  } catch {
    return "An unreadable host function.";
  }
}

function describeOperation(
  op: Op,
  txSource: string,
  into: Pieces,
  account: (ClassicAccountInfo & { sequence?: string }) | undefined,
): boolean {
  const push = (
    kind: DecodedLine["kind"],
    text: string,
    values: readonly DecodedValue[] = [],
    pays?: DecodedPayment,
  ) => {
    into.lines.push({
      depth: 0,
      kind,
      text,
      ...(values.length > 0 ? { values } : {}),
      ...(pays ? { pays } : {}),
    });
  };
  let power = false;
  switch (op.type) {
    case "payment":
      push(
        "payout",
        `Send ${amt(op.amount)} ${assetName(op.asset)} to ${recipientText(op.destination)}.`,
        [recipient(op.destination), ...issuerValues(op.asset)],
        paid(op.asset, op.destination, op.amount),
      );
      if (op.destination === txSource) {
        into.warnings.push({
          severity: "warning",
          code: "payment-to-self",
          message: "A payment goes to the treasury itself. It moves nothing.",
        });
      }
      break;
    case "createAccount":
      push(
        "payout",
        `Create the account ${recipientText(op.destination)} and fund it with ${amt(op.startingBalance)} XLM.`,
        [fullValue("account", op.destination)],
        paid("native", op.destination, op.startingBalance),
      );
      break;
    case "changeTrust":
      push(
        "governance",
        op.limit === "0.0000000" || op.limit === "0"
          ? `Remove the trustline for ${lineName(op.line)}.`
          : `Trust ${lineName(op.line)}${op.limit ? ` up to ${amt(op.limit)}` : ""}.`,
        lineValues(op.line),
      );
      break;
    case "accountMerge":
      push(
        "power",
        `POWER CALL: merge this account into ${recipientText(op.destination)}, moving its whole XLM balance and deleting it.`,
        [recipient(op.destination)],
      );
      into.warnings.push({
        severity: "critical",
        code: "classic-account-merge",
        message: `This deletes the treasury account and sends its whole XLM balance to ${op.destination}. It needs the highest threshold and cannot be undone.`,
      });
      power = true;
      break;
    case "bumpSequence":
      if (op.bumpTo === "0") {
        push(
          "governance",
          "Consumes this sequence number: every other pending transaction at this or an earlier sequence stops working.",
        );
      } else {
        push(
          "governance",
          `Move the account's sequence number to ${op.bumpTo}. Every other pending proposal at an earlier sequence stops working.`,
        );
        const far = bumpIsHuge(op.bumpTo, account?.sequence);
        into.warnings.push({
          severity: far ? "critical" : "warning",
          code: far ? "classic-bump-sequence-huge" : "classic-bump-sequence",
          message: far
            ? `Bumping the sequence number to ${op.bumpTo} jumps far past where the account is${account?.sequence === undefined ? "" : ` (${account.sequence})`}. Every pending proposal of this account stops working, every transaction signed in advance is lost, and a number this large can leave the account unable to send anything again. Check the number digit by digit.`
            : `Bumping the sequence number to ${op.bumpTo} invalidates every pending proposal of this account at or below that number${account?.sequence === undefined ? "" : ` (the account is at ${account.sequence} now)`}.`,
        });
      }
      break;
    case "manageData": {
      const value = op.value;
      if (value === undefined) {
        push("other", `Remove the data entry "${op.name}" from the account.`);
      } else {
        let shown = toHex(value);
        try {
          shown = `"${new TextDecoder("utf-8", { fatal: true }).decode(value)}"`;
        } catch {
          shown = `0x${shown}`;
        }
        push("other", `Set the data entry "${op.name}" on the account to ${shown}.`);
      }
      break;
    }
    case "setOptions": {
      let any = false;
      if (op.signer) {
        any = true;
        const { key, type } = signerKey(op.signer);
        const old = account?.signers.find((s) => s.key === key);
        const label = type === "ed25519_public_key" ? key : `${type} ${key}`;
        const values = [fullValue("signer", key, type)];
        if (op.signer.weight === 0) {
          push(
            "governance",
            `Remove signer ${label}${old ? ` (weight ${old.weight})` : ""}.`,
            values,
          );
        } else if (old) {
          push(
            "governance",
            `Change the weight of signer ${label} from ${old.weight} to ${op.signer.weight}.`,
            values,
          );
        } else {
          push("governance", `Add signer ${label} with weight ${op.signer.weight}.`, values);
        }
      }
      if (op.masterWeight !== undefined) {
        any = true;
        push("governance", `Set the weight of the account's own key to ${op.masterWeight}.`);
      }
      const t = [
        op.lowThreshold !== undefined ? `low ${op.lowThreshold}` : null,
        op.medThreshold !== undefined ? `medium ${op.medThreshold}` : null,
        op.highThreshold !== undefined ? `high ${op.highThreshold}` : null,
      ].filter((x): x is string => x !== null);
      if (t.length > 0) {
        any = true;
        push("governance", `Set thresholds: ${t.join(", ")}.`);
      }
      if (op.homeDomain !== undefined) {
        any = true;
        push("other", `Set the home domain to "${op.homeDomain}".`);
      }
      if (op.setFlags !== undefined || op.clearFlags !== undefined) {
        any = true;
        push(
          "other",
          `Change account flags (set ${flagNames(op.setFlags)}, clear ${flagNames(op.clearFlags)}).`,
        );
      }
      if (op.inflationDest !== undefined) {
        any = true;
        push("other", `Set the inflation destination to ${op.inflationDest}.`, [
          fullValue("account", op.inflationDest),
        ]);
      }
      if (!any) push("other", "An account options operation that changes nothing.");
      power = op.signer !== undefined || op.masterWeight !== undefined || t.length > 0;
      break;
    }
    case "pathPaymentStrictSend":
    case "pathPaymentStrictReceive":
      into.warnings.push({
        severity: "critical",
        code: "classic-path-payment",
        message:
          "A path payment converts one asset into another at market rates. Read the amounts, the assets and their issuers, and the limits carefully.",
      });
      push(
        "payout",
        op.type === "pathPaymentStrictSend"
          ? `Send exactly ${amt(op.sendAmount)} ${assetName(op.sendAsset)} and deliver at least ${amt(op.destMin)} ${assetName(op.destAsset)} to ${recipientText(op.destination)}.`
          : `Deliver exactly ${amt(op.destAmount)} ${assetName(op.destAsset)} to ${recipientText(op.destination)}, spending at most ${amt(op.sendMax)} ${assetName(op.sendAsset)}.`,
        [recipient(op.destination), ...issuerValues(op.sendAsset, op.destAsset)],
      );
      break;
    default: {
      const reason = DANGEROUS[op.type];
      const detail = op.type === "invokeHostFunction" ? hostFunctionText(op) : plainOperation(op);
      into.warnings.push({
        severity: "critical",
        code: reason ? "classic-dangerous-operation" : "unrecognized-operation",
        message: reason
          ? `The operation ${op.type} is not described in full by this product. ${reason} Read it in the transaction before approving: ${detail}`
          : `The operation ${op.type} is not one this product knows how to read. Read it in the transaction before approving: ${detail}`,
      });
      push("other", `Operation ${op.type}. ${detail}`);
      power = true;
    }
  }
  return power;
}

function memoLine(tx: Transaction): { type: string; text: string } {
  const m = tx.memo;
  if (m.type === "none") return { type: "none", text: "No memo" };
  const v = m.value;
  if (m.type === "text") {
    if (typeof v === "string") return { type: "text", text: `Memo (text): "${v}"` };
    if (v instanceof Uint8Array) {
      try {
        return {
          type: "text",
          text: `Memo (text): "${new TextDecoder("utf-8", { fatal: true }).decode(v)}"`,
        };
      } catch {
        return { type: "text", text: `Memo (text, not valid UTF-8): 0x${toHex(v)}` };
      }
    }
  }
  if (v instanceof Uint8Array) return { type: m.type, text: `Memo (${m.type}): 0x${toHex(v)}` };
  return { type: m.type, text: `Memo (${m.type}): ${String(v)}` };
}

/** Describe a classic proposal from its transaction, never from text supplied with it. */
export function describeClassic(
  proposal: ClassicProposal,
  ctx: ClassicDecodeContext = {},
): DecodedClassic {
  const tx: Transaction = parseClassicProposal(proposal);
  const into: Pieces = { lines: [], warnings: [] };
  const ops = tx.operations;

  let hasPower = false;
  const payments = ops.filter((o) => o.type === "payment");
  if (ops.length > 1 && payments.length === ops.length) {
    const totals = new Map<string, bigint>();
    for (const p of payments) {
      if (p.type !== "payment") continue;
      const name = assetName(p.asset);
      totals.set(name, (totals.get(name) ?? 0n) + toStroops(p.amount));
    }
    const sums = [...totals].map(([n, v]) => `${fromStroops(v)} ${n}`).join(" and ");
    into.lines.push({
      depth: 0,
      kind: "payout",
      text: `Batch payout: ${payments.length} payments, ${sums} in total.`,
    });
    ops.forEach((op, i) => {
      if (op.type !== "payment") return;
      into.lines.push({
        depth: 1,
        kind: "payout",
        text: `${i + 1}. ${amt(op.amount)} ${assetName(op.asset)} to ${recipientText(op.destination)}`,
        values: [recipient(op.destination), ...issuerValues(op.asset)],
        pays: paid(op.asset, op.destination, op.amount),
      });
      if (op.destination === proposal.account) {
        into.warnings.push({
          severity: "warning",
          code: "payment-to-self",
          message: `Payment ${i + 1} goes to the treasury itself. It moves nothing.`,
        });
      }
    });
    let contractDestinations = 0;
    for (const p of payments) {
      if (p.type === "payment" && p.destination.startsWith("C")) contractDestinations++;
    }
    if (contractDestinations > 0) {
      into.warnings.push({
        severity: "warning",
        code: "payment-to-contract",
        message: `${contractDestinations} payments name a contract address; a classic payment cannot reach a contract that way.`,
      });
    }
  } else {
    for (const op of ops) {
      const first = into.lines.length;
      if (describeOperation(op, proposal.account, into, ctx.account)) hasPower = true;
      const change = classicChangeOf(op);
      const line = into.lines[first];
      if (change !== undefined && line !== undefined) into.lines[first] = { ...line, change };
    }
  }

  if (ctx.account && ops.some((o) => o.type === "setOptions")) {
    const sim = simulateOptions(ops, ctx.account);
    const total = sim.signers.reduce((n, s) => n + s.weight, 0);
    const signing = signingWeight(sim.signers);
    into.lines.push({
      depth: 0,
      kind: "governance",
      text: `After this change: ${sim.signers.length} signers, total weight ${total}${
        signing === total
          ? ""
          : ` (weight ${signing} can sign; hash, pre-authorized and payload signers cannot approve a transaction)`
      }, thresholds low ${sim.thresholds.low}, medium ${sim.thresholds.medium}, high ${sim.thresholds.high}.`,
    });
    into.warnings.push(...lockoutWarnings(sim));
    if (
      sim.thresholds.medium < ctx.account.thresholds.medium ||
      sim.thresholds.high < ctx.account.thresholds.high
    ) {
      into.warnings.push({
        severity: "warning",
        code: "classic-lowers-threshold",
        message:
          "This lowers a threshold, so fewer signers will be able to approve later proposals.",
      });
    }
  }

  const memo = memoLine(tx);
  into.lines.push({ depth: 0, kind: "other", text: memo.text });

  const category = transactionCategory(tx);
  const required = ctx.account ? ctx.account.thresholds[category] : null;
  const totalWeight = ctx.account ? signingWeight(ctx.account.signers) : undefined;
  const requirement = {
    category,
    required,
    text:
      required === null
        ? `Needs the ${category} threshold of the account.`
        : `Needs signatures with total weight ${required} (the ${category} threshold) out of ${totalWeight ?? "?"} available.`,
  };
  const sequence = {
    value: proposal.sequence,
    text:
      ctx.account?.sequence === undefined
        ? `Uses sequence number ${proposal.sequence}. Another proposal at the same number excludes this one.`
        : BigInt(proposal.sequence) === BigInt(ctx.account.sequence) + 1n
          ? `Uses sequence number ${proposal.sequence}, the next one for this account. Another proposal at the same number excludes this one.`
          : BigInt(proposal.sequence) <= BigInt(ctx.account.sequence)
            ? `Uses sequence number ${proposal.sequence}, but the account is already at ${ctx.account.sequence}: this proposal can never run.`
            : `Uses sequence number ${proposal.sequence}; the account is at ${ctx.account.sequence}, so earlier proposals must run first.`,
  };
  const fingerprint = digestFingerprint(proposal.txHash);
  return {
    lines: into.lines,
    warnings: into.warnings,
    hasPower,
    requirement,
    expiry: describeClassicExpiry(proposal.maxTime, ctx.now),
    sequence,
    memo,
    fee: {
      perOperation: String(BigInt(tx.fee) / BigInt(Math.max(1, ops.length))),
      total: tx.fee,
      text: describeFee(BigInt(tx.fee), ops.length),
    },
    fingerprint,
    walletChecks: [
      {
        wallet: "key-tool",
        title: "Any classic wallet or the command line",
        shows: `The transaction hash every signer signs is ${shortWalletValue(proposal.txHash)}; a signer tool that recomputes the transaction prints the fingerprint ${fingerprint}. A wallet shows the operations themselves, so compare those with the lines above.`,
        fields: [{ name: "transaction hash", value: proposal.txHash }],
      },
    ],
  };
}
