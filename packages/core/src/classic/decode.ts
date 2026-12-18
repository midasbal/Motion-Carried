import type { Asset, Transaction } from "@stellar/stellar-sdk";
import type { DecodedLine, DecodedWarning, WalletCheck } from "../accounts/decode.js";
import { shortWalletValue } from "../accounts/decode.js";
import { describeRecipient } from "../accounts/payout.js";
import { digestFingerprint } from "../accounts/proposal.js";
import { toHex } from "../bytes.js";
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
  /** Our fingerprint of the transaction hash, for comparing devices. */
  readonly fingerprint: string;
  readonly walletChecks: readonly WalletCheck[];
}

const short = (a: string): string => `${a.slice(0, 6)}...${a.slice(-4)}`;

const assetName = (a: Asset): string =>
  a.isNative() ? "XLM" : `${a.getCode()} issued by ${short(a.getIssuer() ?? "")}`;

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

function recipient(to: string): string {
  try {
    const r = describeRecipient(to);
    const kind = r.kind === "contract" || r.kind === "muxed-contract" ? "contract " : "";
    return r.muxId === undefined
      ? `${kind}${short(r.base)}`
      : `${kind}${short(r.base)} (muxed id ${r.muxId}, the id only labels the payment)`;
  } catch {
    return to;
  }
}

const approxTime = (seconds: number): string => {
  if (seconds < 90) return "about a minute";
  if (seconds < 5400) return `about ${Math.round(seconds / 60)} minutes`;
  if (seconds < 172800) return `about ${(seconds / 3600).toFixed(1)} hours`;
  return `about ${(seconds / 86400).toFixed(1)} days`;
};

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

function lockoutWarnings(sim: Sim): DecodedWarning[] {
  const total = sim.signers.reduce((n, s) => n + s.weight, 0);
  const out: DecodedWarning[] = [];
  if (total < sim.thresholds.medium) {
    out.push({
      severity: "critical",
      code: "classic-locks-payments",
      message: `After this change the signers add up to weight ${total} but payments need ${sim.thresholds.medium}. Nobody could ever sign a payment from this account again.`,
    });
  } else if (total < sim.thresholds.high) {
    out.push({
      severity: "critical",
      code: "classic-locks-governance",
      message: `After this change the signers add up to weight ${total} but changing signers needs ${sim.thresholds.high}. The signer list could never be changed again.`,
    });
  }
  return out;
}

function describeOperation(
  op: Op,
  txSource: string,
  into: { lines: DecodedLine[]; warnings: DecodedWarning[] },
  account: (ClassicAccountInfo & { sequence?: string }) | undefined,
  depth: number,
): boolean {
  const push = (kind: DecodedLine["kind"], text: string): void => {
    into.lines.push({ depth, kind, text });
  };
  let power = false;
  if (op.source && op.source !== txSource) {
    into.warnings.push({
      severity: "warning",
      code: "operation-other-source",
      message: `An operation acts on behalf of ${op.source}, not on the treasury. It needs that account's own signatures.`,
    });
  }
  switch (op.type) {
    case "payment":
      push(
        "payout",
        `Send ${amt(op.amount)} ${assetName(op.asset)} to ${recipient(op.destination)}.`,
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
        `Create the account ${short(op.destination)} and fund it with ${amt(op.startingBalance)} XLM.`,
      );
      break;
    case "changeTrust":
      push(
        "governance",
        op.limit === "0.0000000" || op.limit === "0"
          ? `Remove the trustline for ${assetName(op.line as Asset)}.`
          : `Trust ${assetName(op.line as Asset)}${op.limit ? ` up to ${amt(op.limit)}` : ""}.`,
      );
      break;
    case "accountMerge":
      push(
        "power",
        `POWER CALL: merge this account into ${short(op.destination)}, moving its whole XLM balance and deleting it.`,
      );
      into.warnings.push({
        severity: "critical",
        code: "classic-account-merge",
        message: `This deletes the treasury account and sends its whole XLM balance to ${op.destination}. It needs the highest threshold and cannot be undone.`,
      });
      power = true;
      break;
    case "bumpSequence":
      push(
        "governance",
        `Move the account's sequence number to ${op.bumpTo}. Every other pending proposal at an earlier sequence stops working.`,
      );
      break;
    case "manageData":
      push("other", `Set the data entry "${op.name}" on the account.`);
      break;
    case "setOptions": {
      let any = false;
      if (op.signer) {
        any = true;
        const { key, type } = signerKey(op.signer);
        const old = account?.signers.find((s) => s.key === key);
        const label = type === "ed25519_public_key" ? short(key) : `${type} ${short(key)}`;
        if (op.signer.weight === 0) {
          push("governance", `Remove signer ${label}${old ? ` (weight ${old.weight})` : ""}.`);
        } else if (old) {
          push(
            "governance",
            `Change the weight of signer ${label} from ${old.weight} to ${op.signer.weight}.`,
          );
        } else {
          push("governance", `Add signer ${label} with weight ${op.signer.weight}.`);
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
          `Change account flags (set ${op.setFlags ?? 0}, clear ${op.clearFlags ?? 0}).`,
        );
      }
      if (op.inflationDest !== undefined) {
        any = true;
        push("other", `Set the inflation destination to ${short(op.inflationDest)}.`);
      }
      if (!any) push("other", "An account options operation that changes nothing.");
      power = op.signer !== undefined || op.masterWeight !== undefined || t.length > 0;
      break;
    }
    case "pathPaymentStrictSend":
    case "pathPaymentStrictReceive":
      into.warnings.push({
        severity: "warning",
        code: "classic-path-payment",
        message:
          "A path payment converts one asset into another at market rates. Read the amounts and limits carefully.",
      });
      push(
        "payout",
        op.type === "pathPaymentStrictSend"
          ? `Send exactly ${amt(op.sendAmount)} ${assetName(op.sendAsset)} and deliver at least ${amt(op.destMin)} ${assetName(op.destAsset)} to ${recipient(op.destination)}.`
          : `Deliver exactly ${amt(op.destAmount)} ${assetName(op.destAsset)} to ${recipient(op.destination)}, spending at most ${amt(op.sendMax)} ${assetName(op.sendAsset)}.`,
      );
      break;
    default:
      into.warnings.push({
        severity: "warning",
        code: "unrecognized-operation",
        message: `The operation ${op.type} is not one this product knows how to read. Read it in the transaction before approving.`,
      });
      push("other", `Operation ${op.type}.`);
  }
  return power;
}

/** Describe a classic proposal from its transaction, never from text supplied with it. */
export function describeClassic(
  proposal: ClassicProposal,
  ctx: ClassicDecodeContext = {},
): DecodedClassic {
  const tx: Transaction = parseClassicProposal(proposal);
  const into = { lines: [] as DecodedLine[], warnings: [] as DecodedWarning[] };
  const ops = tx.operations;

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
        text: `${i + 1}. ${amt(op.amount)} ${assetName(op.asset)} to ${recipient(op.destination)}`,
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
    for (const op of ops) describeOperation(op, proposal.account, into, ctx.account, 0);
  }
  let hasPower = ops.some((o) => o.type === "accountMerge");
  if (ops.some((o) => o.type === "setOptions")) {
    hasPower = ops.some(
      (o) =>
        o.type === "accountMerge" ||
        (o.type === "setOptions" &&
          (o.signer !== undefined ||
            o.masterWeight !== undefined ||
            o.lowThreshold !== undefined ||
            o.medThreshold !== undefined ||
            o.highThreshold !== undefined)),
    );
  }

  if (ctx.account && ops.some((o) => o.type === "setOptions")) {
    const sim = simulateOptions(ops, ctx.account);
    const total = sim.signers.reduce((n, s) => n + s.weight, 0);
    into.lines.push({
      depth: 0,
      kind: "governance",
      text: `After this change: ${sim.signers.length} signers, total weight ${total}, thresholds low ${sim.thresholds.low}, medium ${sim.thresholds.medium}, high ${sim.thresholds.high}.`,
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

  const category = transactionCategory(tx);
  const required = ctx.account ? ctx.account.thresholds[category] : null;
  const totalWeight = ctx.account?.signers.reduce((n, s) => n + s.weight, 0);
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
