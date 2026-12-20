import { Address, type rpc, StrKey } from "@stellar/stellar-sdk";
import { readUint64BE } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import { address, i128, scStruct, vec } from "../scval.js";
import { type DraftResult, draftSmartProposal, type SmartCall } from "./proposal.js";

/**
 * Payees per batch transaction. Measured on testnet: the per-transaction event cap decides
 * it. With a spending limit each payee adds about 1.5 KB of events and a transaction may
 * carry 16 KB, so 10 is the ceiling; 8 leaves room for longer addresses. Without a limit
 * the ceiling is 15 and 12 is the default.
 */
export const CHUNK_SIZE_WITH_LIMIT = 8;
export const CHUNK_SIZE_THRESHOLD_ONLY = 12;

export interface PayoutLine {
  /** G, M, C or W address. */
  readonly to: string;
  /** Token base units; must be positive. */
  readonly amount: bigint;
}

export type RecipientKind = "account" | "muxed-account" | "contract" | "muxed-contract";

export interface RecipientInfo {
  readonly input: string;
  readonly kind: RecipientKind;
  /** The G or C address that actually receives the funds. */
  readonly base: string;
  /** The id of a muxed address. It only labels the payment for the receiver. */
  readonly muxId?: bigint;
}

/** Split an address into what receives the funds and the muxed id, if any. */
export function describeRecipient(input: string): RecipientInfo {
  if (StrKey.isValidEd25519PublicKey(input)) return { input, kind: "account", base: input };
  if (StrKey.isValidContract(input)) return { input, kind: "contract", base: input };
  if (StrKey.isValidMed25519PublicKey(input)) {
    const raw = StrKey.decodeMed25519PublicKey(input);
    return {
      input,
      kind: "muxed-account",
      base: StrKey.encodeEd25519PublicKey(raw.subarray(0, 32)),
      muxId: readUint64BE(raw.subarray(32)),
    };
  }
  if (StrKey.isValidMuxedContract(input)) {
    const raw = StrKey.decodeMuxedContract(input);
    return {
      input,
      kind: "muxed-contract",
      base: StrKey.encodeContract(raw.subarray(0, 32)),
      muxId: readUint64BE(raw.subarray(32)),
    };
  }
  throw new Error(`"${input}" is not a Stellar address (expected G, M, C or W)`);
}

export interface RecipientContext {
  readonly account: string;
  readonly token: string;
  readonly batchContracts: readonly string[];
}

export interface RecipientNote {
  readonly index: number;
  readonly code: "duplicate-payee" | "payment-to-contract" | "muxed-payee";
  readonly severity: "warning" | "info";
  readonly message: string;
}

export interface RecipientCheck {
  readonly refusals: readonly string[];
  readonly notes: readonly RecipientNote[];
  readonly recipients: readonly RecipientInfo[];
}

const short = (a: string): string => `${a.slice(0, 6)}...${a.slice(-4)}`;

/**
 * Check where a payout sends money. Refusals are destinations that lose or loop
 * the funds; notes are things a signer should read before approving.
 */
export function checkRecipients(
  ctx: RecipientContext,
  lines: readonly PayoutLine[],
): RecipientCheck {
  const refusals: string[] = [];
  const notes: RecipientNote[] = [];
  const recipients: RecipientInfo[] = [];
  const firstSeen = new Map<string, number>();
  if (lines.length === 0) refusals.push("The payout has no recipients.");
  lines.forEach((line, i) => {
    const n = i + 1;
    let info: RecipientInfo;
    try {
      info = describeRecipient(line.to);
    } catch (e) {
      refusals.push(`Payment ${n}: ${(e as Error).message}.`);
      return;
    }
    recipients.push(info);
    if (line.amount <= 0n) {
      refusals.push(`Payment ${n} to ${short(info.input)} has an amount that is not positive.`);
    } else if (line.amount > MAX_AMOUNT) {
      refusals.push(`Payment ${n} to ${short(info.input)} is larger than a token amount can be.`);
    }
    const earlier = firstSeen.get(info.input);
    if (earlier === undefined) firstSeen.set(info.input, n);
    else {
      notes.push({
        index: i,
        code: "duplicate-payee",
        severity: "warning",
        message: `Payment ${n} goes to the same address as payment ${earlier} (${short(info.input)}). Check that it is not entered twice by mistake.`,
      });
    }
    if (ctx.batchContracts.includes(info.base)) {
      refusals.push(
        `Payment ${n} goes to the batch payout contract (${short(info.base)}). It holds nothing and has no way to send funds on, so anything sent there is lost forever.`,
      );
    } else if (info.base === ctx.token) {
      refusals.push(
        `Payment ${n} goes to the token contract itself (${short(info.base)}). Tokens held at their own contract address cannot be recovered by anyone.`,
      );
    } else if (info.base === ctx.account) {
      refusals.push(
        `Payment ${n} goes to the treasury itself (${short(info.base)}). It moves nothing and still uses up part of the spending limit.`,
      );
    } else if (info.kind === "contract" || info.kind === "muxed-contract") {
      notes.push({
        index: i,
        code: "payment-to-contract",
        severity: "warning",
        message: `Payment ${n} goes to a contract (${short(info.base)}): make sure it can receive and use these funds.`,
      });
    }
    if (info.muxId !== undefined) {
      notes.push({
        index: i,
        code: "muxed-payee",
        severity: "info",
        message: `Payment ${n} uses a muxed address: the funds go to ${short(info.base)} and the id ${info.muxId} only labels the payment for the receiver.`,
      });
    }
  });
  return { refusals, notes, recipients };
}

/** A payout the checks refused. `reasons` has one plain sentence per problem. */
export class PayoutRefused extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(`This payout is refused:\n${reasons.map((r) => `- ${r}`).join("\n")}`);
    this.name = "PayoutRefused";
    this.reasons = reasons;
  }
}

/** Split a payout into transactions of at most `size` payees, keeping the order. */
export function splitIntoChunks<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1)
    throw new Error("The chunk size must be a positive whole number");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const payoutTotal = (lines: readonly PayoutLine[]): bigint =>
  lines.reduce((sum, l) => sum + l.amount, 0n);

/** Largest amount a token transfer can carry: the top of an i128. */
export const MAX_AMOUNT = (1n << 127n) - 1n;

/** Throws a plain error unless the amount is a positive whole number that fits an i128. */
function assertAmount(amount: bigint, what: string): void {
  if (typeof amount !== "bigint" || amount <= 0n) {
    throw new Error(`${what} must be a positive amount in base units`);
  }
  if (amount > MAX_AMOUNT) throw new Error(`${what} is larger than a token amount can be`);
}

/** One token transfer from the treasury. */
export function transferCall(token: string, from: string, line: PayoutLine): SmartCall {
  assertAmount(line.amount, "The transfer amount");
  return {
    contract: token,
    function: "transfer",
    args: [address(from), Address.fromString(line.to).toScVal(), i128(line.amount)],
  };
}

/** A call to the batch contract that pays every line, each as its own authorization context. */
export function batchTransferCall(
  batch: string,
  token: string,
  from: string,
  lines: readonly PayoutLine[],
): SmartCall {
  if (lines.length === 0) throw new Error("A batch needs at least one payment");
  lines.forEach((l, i) => {
    assertAmount(l.amount, `The amount of payment ${i + 1}`);
  });
  return {
    contract: batch,
    function: "batch_transfer",
    args: [
      address(token),
      address(from),
      vec(
        lines.map((l) =>
          scStruct({ to: Address.fromString(l.to).toScVal(), amount: i128(l.amount) }),
        ),
      ),
    ],
  };
}

/**
 * The rule id for every context of a batch call, in tree order: the root batch call
 * under the batch rule, then each transfer under the payout rule.
 */
export const batchRuleIds = (
  batchRuleId: number,
  payoutRuleId: number,
  count: number,
): number[] => [batchRuleId, ...Array<number>(count).fill(payoutRuleId)];

export interface BatchPayoutParams {
  readonly account: string;
  readonly token: string;
  readonly batch: string;
  readonly lines: readonly PayoutLine[];
  readonly batchRuleId: number;
  readonly payoutRuleId: number;
  readonly sourceAccount: string;
}

/** Draft a batch payout after the recipient checks. Throws PayoutRefused before touching the network. */
export async function draftBatchPayout(
  server: rpc.Server,
  network: NetworkConfig,
  p: BatchPayoutParams,
): Promise<DraftResult & { readonly notes: readonly RecipientNote[] }> {
  const check = checkRecipients(
    { account: p.account, token: p.token, batchContracts: [p.batch] },
    p.lines,
  );
  if (check.refusals.length > 0) throw new PayoutRefused(check.refusals);
  const draft = await draftSmartProposal(server, network, {
    account: p.account,
    call: batchTransferCall(p.batch, p.token, p.account, p.lines),
    ruleIds: batchRuleIds(p.batchRuleId, p.payoutRuleId, p.lines.length),
    sourceAccount: p.sourceAccount,
    batchContracts: [p.batch],
  });
  return { ...draft, notes: check.notes };
}

export interface TransferPayoutParams {
  readonly account: string;
  readonly token: string;
  readonly batchContracts?: readonly string[];
  readonly line: PayoutLine;
  readonly payoutRuleId: number;
  readonly sourceAccount: string;
}

/** Draft a single transfer after the recipient checks. */
export async function draftTransferPayout(
  server: rpc.Server,
  network: NetworkConfig,
  p: TransferPayoutParams,
): Promise<DraftResult & { readonly notes: readonly RecipientNote[] }> {
  const check = checkRecipients(
    { account: p.account, token: p.token, batchContracts: p.batchContracts ?? [] },
    [p.line],
  );
  if (check.refusals.length > 0) throw new PayoutRefused(check.refusals);
  const draft = await draftSmartProposal(server, network, {
    account: p.account,
    call: transferCall(p.token, p.account, p.line),
    ruleIds: p.payoutRuleId,
    sourceAccount: p.sourceAccount,
    batchContracts: p.batchContracts ?? [],
  });
  return { ...draft, notes: check.notes };
}
