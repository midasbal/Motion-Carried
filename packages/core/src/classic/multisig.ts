// Turn a funded single-key classic account into an M of N multisig: the plan (everything checked
// before anything is sent), the operations in the order the network can apply them, and the
// transaction that carries them. Nothing here signs or sends.

import type { Horizon } from "@stellar/stellar-sdk";
import { Account, Operation, StrKey, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import { threeSignerNote } from "../accounts/template.js";
import type { GovernFinding } from "../govern/types.js";
import { classicPlanToken } from "../plan-token.js";
import { loadClassicAccount } from "./account.js";
import { MAX_CLASSIC_SIGNERS, MAX_CLASSIC_WEIGHT, reachable } from "./authority.js";
import {
  type CheckReport,
  type CheckSigner,
  checkAccount,
  loadClassicDetails,
  signerAccountsExist,
} from "./check.js";
import { describeClassic } from "./decode.js";
import { buildClassicProposal } from "./proposal.js";
import { DEFAULT_BASE_RESERVE_STROOPS } from "./reserve.js";
import { reserveOf, STROOPS_PER_XLM, spendableAboveReserve, stroopsOf } from "./spendable.js";
import type { ClassicAccountInfo } from "./threshold.js";

/** The creating transaction is signed and sent at once, so it stays valid only briefly. */
const CREATE_LIFETIME_SECONDS = 120;

/** Thrown when a plan cannot be made safely. The message says what to change. Nothing was sent. */
export class ClassicCreateRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClassicCreateRefused";
  }
}

export interface ClassicCreateSigner {
  /** A plain Ed25519 public key (G address). */
  readonly key: string;
  readonly weight: number;
  /** How the person named it (a keystore name), shown next to the address. */
  readonly label?: string;
}

export interface ClassicCreateInput {
  /** The account to turn into a multisig: the funded single-key account. */
  readonly account: string;
  /** The signers to add, not counting the account's own key. */
  readonly signers: readonly ClassicCreateSigner[];
  /** Weight the account's own key keeps. Default 0: it stops signing. */
  readonly masterWeight?: number;
  readonly low?: number;
  readonly medium?: number;
  readonly high?: number;
}

/** The account as the chain has it now, as far as the plan needs. */
export interface ClassicCreateCurrent {
  readonly info: ClassicAccountInfo & { readonly sequence: string };
  /** Native balance in stroops. */
  readonly balanceStroops: bigint;
  /** Entries that hold reserve: trustlines, offers, data entries, signers. */
  readonly subentries: number;
  readonly numSponsoring: number;
  readonly numSponsored: number;
  readonly sellingLiabilitiesStroops: bigint;
}

/** One planned operation, in the order it is sent. */
export type ClassicCreateStep =
  | { readonly kind: "add-signer"; readonly key: string; readonly weight: number }
  | {
      readonly kind: "set-authority";
      readonly masterWeight: number;
      readonly low: number;
      readonly medium: number;
      readonly high: number;
    };

export interface ClassicCreateCategory {
  readonly category: "low" | "medium" | "high";
  readonly threshold: number;
  /** The fewest signers that reach it, heaviest first. */
  readonly smallest: readonly CheckSigner[];
  /** Signers whose loss alone puts this threshold out of reach. */
  readonly lossBreaks: readonly string[];
}

export interface ClassicCreatePlan {
  readonly account: string;
  /** Every signer after the change with a weight above zero, the account's own key included when it keeps weight. */
  readonly signers: readonly (ClassicCreateSigner & { readonly master: boolean })[];
  readonly masterWeight: number;
  readonly thresholds: { readonly low: number; readonly medium: number; readonly high: number };
  /** Where each threshold came from: given, or the default and how it was chosen. */
  readonly thresholdBasis: Readonly<Record<"low" | "medium" | "high", string>>;
  readonly totalWeight: number;
  readonly categories: readonly ClassicCreateCategory[];
  readonly steps: readonly ClassicCreateStep[];
  /** Stroops of reserve the new signers need, and what the account can spend above its own reserve. */
  readonly reserveNeededStroops: bigint;
  readonly spendableStroops: bigint;
  readonly findings: readonly GovernFinding[];
  /** Plain words, in reading order, whole addresses. */
  readonly lines: readonly string[];
}

const stroopsText = (n: bigint): string => {
  const whole = n / STROOPS_PER_XLM;
  const frac = (n % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
};

const isByte = (n: unknown, min: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= MAX_CLASSIC_WEIGHT;

/** The strict majority of a total weight: more than half. */
export const strictMajority = (total: number): number => Math.floor(total / 2) + 1;

/**
 * Plan the change. Refuses, with the reason, whatever would leave the account unable to sign a
 * payment or to change its own signers, whatever is out of range, and an account that is not a
 * plain single-key account or cannot pay the reserve. Defaults: with four or more signers of
 * weight 1, medium is half of them rounded up and high is one more; otherwise both are a strict
 * majority of the total weight. low is the medium threshold, because a low-threshold signer can
 * use up the account's next sequence number and so cancel any prepared transaction (give --low 1
 * on purpose to allow that).
 */
export function planClassicCreate(
  input: ClassicCreateInput,
  current: ClassicCreateCurrent,
  opts: { readonly baseReserveStroops?: bigint; readonly baseFee?: string } = {},
): ClassicCreatePlan {
  const account = input.account;
  if (!StrKey.isValidEd25519PublicKey(account)) {
    throw new ClassicCreateRefused(`"${account}" is not a G address.`);
  }
  if (current.info.id !== account) {
    throw new ClassicCreateRefused("The account that was read is not the account to change.");
  }

  // The account today: exactly one signer, its own key, able to change signers alone.
  const others = current.info.signers.filter((s) => s.key !== account && s.weight > 0);
  const own = current.info.signers.find((s) => s.key === account);
  if (others.length > 0 || current.info.signers.some((s) => s.type !== "ed25519_public_key")) {
    throw new ClassicCreateRefused(
      `${account} already has other signers, so it is not a single-key account. Change its signers with carried govern classic instead: creating a multisig starts from one key.`,
    );
  }
  if (!own || own.weight < Math.max(1, current.info.thresholds.high)) {
    throw new ClassicCreateRefused(
      `The account's own key weighs ${own?.weight ?? 0} but changing signers needs ${Math.max(1, current.info.thresholds.high)}, so the key you hold cannot make this change.`,
    );
  }

  // Signers: plain keys, no repeats, weights in range, within the protocol's limit.
  const masterWeight = input.masterWeight ?? 0;
  if (!isByte(masterWeight, 0)) {
    throw new ClassicCreateRefused(
      `The master weight must be a whole number from 0 to ${MAX_CLASSIC_WEIGHT}, not ${String(masterWeight)}.`,
    );
  }
  const seen = new Set<string>();
  for (const s of input.signers) {
    if (!StrKey.isValidEd25519PublicKey(s.key)) {
      throw new ClassicCreateRefused(`"${s.key}" is not a G address (a signer's public key).`);
    }
    if (s.key === account) {
      throw new ClassicCreateRefused(
        `${s.key} is the account's own key. Give its weight with --master-weight instead of listing it as a signer.`,
      );
    }
    if (seen.has(s.key)) {
      throw new ClassicCreateRefused(`${s.key} is listed twice. Each signer appears once.`);
    }
    seen.add(s.key);
    if (!isByte(s.weight, 1)) {
      throw new ClassicCreateRefused(
        `The weight of ${s.key} must be a whole number from 1 to ${MAX_CLASSIC_WEIGHT}, not ${String(s.weight)}. A signer with no weight can sign nothing.`,
      );
    }
  }
  if (input.signers.length === 0) {
    throw new ClassicCreateRefused(
      `No signer was given. Give the signers with --signer${
        masterWeight === 0
          ? ": with no signer and no weight on the account's own key, nobody would be able to sign"
          : ", since a multisig needs more than the account's own key"
      }.`,
    );
  }
  if (input.signers.length > MAX_CLASSIC_SIGNERS) {
    throw new ClassicCreateRefused(
      `An account holds at most ${MAX_CLASSIC_SIGNERS} signers besides its own key; this plan has ${input.signers.length}.`,
    );
  }

  const total = input.signers.reduce((n, s) => n + s.weight, 0) + masterWeight;
  const basis: Record<"low" | "medium" | "high", string> = {
    low: "",
    medium: "",
    high: "",
  };
  // Four or more equal signers can have changes need more than payments and still lose a key.
  const equal = masterWeight <= 1 && input.signers.every((s) => s.weight === 1);
  const spare = equal && total >= 4;
  const medium =
    input.medium !== undefined
      ? { value: input.medium, basis: "as given" }
      : spare
        ? { value: Math.ceil(total / 2), basis: `default: half of ${total}, rounded up` }
        : {
            value: strictMajority(total),
            basis: `default: a strict majority of the total weight ${total}`,
          };
  const high =
    input.high !== undefined
      ? { value: input.high, basis: "as given" }
      : spare
        ? {
            value: Math.max(Math.ceil(total / 2) + 1, medium.value),
            basis: "default: one more than the medium default, and never below medium",
          }
        : {
            value: strictMajority(total),
            basis: `default: a strict majority of the total weight ${total}`,
          };
  const low =
    input.low === undefined
      ? {
          value: medium.value,
          basis:
            "default: the same as medium, so no single signer can cancel prepared transactions",
        }
      : { value: input.low, basis: "as given" };
  basis.low = low.basis;
  basis.medium = medium.basis;
  basis.high = high.basis;
  for (const [name, v] of [
    ["medium", medium.value],
    ["high", high.value],
    ["low", low.value],
  ] as const) {
    if (!isByte(v, 1)) {
      throw new ClassicCreateRefused(
        `The ${name} threshold must be a whole number from 1 to ${MAX_CLASSIC_WEIGHT}, not ${String(v)}. A threshold of 0 would let a signature of no weight count.`,
      );
    }
    if (!reachable(total, v)) {
      throw new ClassicCreateRefused(
        `The ${name} threshold ${v} is above the total weight of every signer together (${total}), so it could never be reached${
          name === "high"
            ? " and the signers could never be changed again"
            : name === "medium"
              ? " and no payment could ever be signed"
              : ""
        }. Lower it or add weight.`,
      );
    }
  }
  const thresholds = { low: low.value, medium: medium.value, high: high.value };

  // Reserve: each new signer adds one entry of one base reserve; the fee is charged too.
  const base = opts.baseReserveStroops ?? DEFAULT_BASE_RESERVE_STROOPS;
  const facts = {
    balance: current.balanceStroops,
    selling: current.sellingLiabilitiesStroops,
    entries: current.subentries + current.numSponsoring - current.numSponsored,
  };
  const minAfter = reserveOf(facts, base, input.signers.length);
  const feePerOp = BigInt(opts.baseFee ?? "100");
  const fee = feePerOp * BigInt(input.signers.length + 1);
  const spendable = current.balanceStroops - current.sellingLiabilitiesStroops;
  const reserveNeeded = BigInt(input.signers.length) * base;
  if (spendableAboveReserve(facts, base, input.signers.length) < fee) {
    throw new ClassicCreateRefused(
      `The account holds ${stroopsText(current.balanceStroops)} XLM; after the ${input.signers.length} new signer${input.signers.length === 1 ? "" : "s"} it must keep at least ${stroopsText(minAfter)} XLM as reserve plus ${stroopsText(fee)} XLM for the fee. Fund it with at least ${stroopsText(minAfter + fee - spendable)} XLM more.`,
    );
  }

  // The account as it will be, run through the same check a person gets afterwards.
  const after: ClassicAccountInfo = {
    id: account,
    signers: [
      ...(masterWeight > 0
        ? [{ key: account, weight: masterWeight, type: "ed25519_public_key" }]
        : []),
      ...input.signers.map((s) => ({
        key: s.key,
        weight: s.weight,
        type: "ed25519_public_key",
      })),
    ],
    thresholds,
  };
  const xr = checkAccount(after);
  const categories: ClassicCreateCategory[] = xr.categories.map((c) => ({
    category: c.category,
    threshold: c.threshold,
    smallest: c.smallest,
    lossBreaks: xr.signers
      .filter((s) => s.weight > 0 && xr.totalWeight - s.weight < c.threshold)
      .map((s) => s.key),
  }));

  // The same lockout simulation a signer sees on any transaction that changes signers.
  const steps = classicCreateSteps(input.signers, masterWeight, thresholds);
  const probe = buildClassicProposal({
    account,
    accountSequence: current.info.sequence,
    operations: classicCreateOperations(steps),
    networkPassphrase: "probe",
    maxTime: 2,
    minTime: 1,
  });
  const decoded = describeClassic(probe, { account: current.info, now: 0 });
  const locks = decoded.warnings.filter((w) => w.code.startsWith("classic-locks"));
  if (locks.length > 0) {
    throw new ClassicCreateRefused(`${locks.map((w) => w.message).join(" ")} Nothing was changed.`);
  }

  const findings = createFindings(xr.findings, categories, masterWeight, input.signers.length);
  if (equal && total === 3) {
    findings.push({
      code: "three-signers",
      severity: "warning",
      message: threeSignerNote(
        medium.value,
        high.value,
        "Add a fourth `--signer` to this command and leave out the threshold flags.",
        "`carried govern classic ADDRESS --add-signer G...:1 --medium 2 --high 3 --key NAME`.",
      ),
    });
  }
  const signers = [
    ...(masterWeight > 0
      ? [
          {
            key: account,
            weight: masterWeight,
            master: true as const,
            label: "the account's own key",
          },
        ]
      : []),
    ...input.signers.map((s) => ({ ...s, master: false as const })),
  ];

  const lines: string[] = [
    `Account ${account} becomes a multisig account (${input.signers.length} signer${input.signers.length === 1 ? "" : "s"} added, total weight ${total}).`,
    "",
    "Signers after the change:",
    ...signers.map(
      (s) =>
        `  weight ${String(s.weight).padStart(3)}  ${s.key}${s.master ? "  (the account's own key)" : s.label ? `  (${s.label})` : ""}`,
    ),
    ...(masterWeight === 0
      ? [
          `  weight   0  ${account}  (the account's own key: it can no longer sign anything for this account)`,
        ]
      : []),
    "",
    `Thresholds: low ${thresholds.low} (${basis.low}), medium ${thresholds.medium} (${basis.medium}), high ${thresholds.high} (${basis.high}).`,
    ...xr.summary.slice(1),
    ...(categories.every((c) => c.lossBreaks.length === 0)
      ? ["Losing any one key still leaves every threshold reachable."]
      : categories
          .filter((c) => c.lossBreaks.length > 0)
          .map(
            (c) =>
              `Losing ${c.lossBreaks.length === xr.signers.length ? "any one key" : c.lossBreaks.length === 1 ? `the key ${c.lossBreaks[0]}` : `any of ${c.lossBreaks.length} keys`} would put the ${c.category} threshold of ${c.threshold} out of reach.`,
          )),
    "",
    `Sent as one transaction of ${steps.length} operations signed now by the account's own key: ${input.signers.length} signer${input.signers.length === 1 ? "" : "s"} added first, then one operation sets the account's own weight and the three thresholds. The account has one key until the last operation, so the change cannot stop half way.`,
    `Cost: about ${stroopsText(fee)} XLM in fees (the network charges what the ledger needs, usually less) and ${stroopsText(reserveNeeded)} XLM of reserve held for the new signers. The account's reserve after the change is ${stroopsText(minAfter)} XLM.`,
  ];

  return {
    account,
    signers,
    masterWeight,
    thresholds,
    thresholdBasis: basis,
    totalWeight: total,
    categories,
    steps,
    reserveNeededStroops: reserveNeeded,
    spendableStroops: spendable,
    findings,
    lines,
  };
}

function createFindings(
  check: readonly { severity: string; code: string; message: string }[],
  categories: readonly ClassicCreateCategory[],
  masterWeight: number,
  added: number,
): GovernFinding[] {
  const out: GovernFinding[] = [];
  const high = categories.find((c) => c.category === "high") as ClassicCreateCategory;
  const medium = categories.find((c) => c.category === "medium") as ClassicCreateCategory;
  const people = added + (masterWeight > 0 ? 1 : 0);
  if (high.lossBreaks.length > 0) {
    out.push({
      code: "one-key-from-lockout",
      severity: "critical",
      message:
        people === 1
          ? "One key is the only signer. Losing it locks the account for good: nobody could sign a payment or change the signers."
          : `Losing ${high.lossBreaks.length === people ? "any one key" : `one of ${high.lossBreaks.length} keys`} would make the high threshold of ${high.threshold} unreachable: the signers could never be changed again, and a lost or compromised key could not be replaced.`,
    });
  }
  if (medium.lossBreaks.length > 0 && people > 1) {
    out.push({
      code: "one-key-stops-payments",
      severity: "warning",
      message: `Losing ${medium.lossBreaks.length === people ? "any one key" : `one of ${medium.lossBreaks.length} keys`} would put the medium threshold of ${medium.threshold} out of reach: no payment could be signed any more.`,
    });
  }
  for (const f of check) {
    // The one-key-loss findings above say the same in the language of this plan.
    if (f.code === "single-key-account") continue;
    out.push({
      code: f.code,
      severity:
        f.severity === "critical" ? "critical" : f.severity === "warning" ? "warning" : "info",
      message: f.message,
    });
  }
  const order = { critical: 0, warning: 1, info: 2 } as const;
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

/**
 * The operations in an order the network applies without ever leaving the account in a state its
 * own signature cannot finish: signers first (a signer needs only the key that signs the transaction,
 * which still has full weight), then one operation that sets the account's own weight and all three
 * thresholds together. The network checks every operation against the account as it was when the
 * transaction started (observed on testnet, see the governance planner), so all of them are checked
 * against the old thresholds, which the account's own key meets; the order would work either way.
 */
export function classicCreateSteps(
  signers: readonly ClassicCreateSigner[],
  masterWeight: number,
  thresholds: { low: number; medium: number; high: number },
): ClassicCreateStep[] {
  return [
    ...signers.map((s) => ({ kind: "add-signer" as const, key: s.key, weight: s.weight })),
    { kind: "set-authority" as const, masterWeight, ...thresholds },
  ];
}

export function classicCreateOperations(steps: readonly ClassicCreateStep[]): xdr.Operation[] {
  return steps.map((s) =>
    s.kind === "add-signer"
      ? Operation.setOptions({ signer: { ed25519PublicKey: s.key, weight: s.weight } })
      : Operation.setOptions({
          masterWeight: s.masterWeight,
          lowThreshold: s.low,
          medThreshold: s.medium,
          highThreshold: s.high,
        }),
  );
}

/** The unsigned transaction for a plan; the caller signs it with the account's own key and sends it. */
export function buildClassicCreateTransaction(
  plan: ClassicCreatePlan,
  p: {
    readonly sequence: string;
    readonly networkPassphrase: string;
    readonly baseFee: string;
  },
) {
  const b = new TransactionBuilder(new Account(plan.account, p.sequence), {
    fee: p.baseFee,
    networkPassphrase: p.networkPassphrase,
  });
  for (const op of classicCreateOperations(plan.steps)) b.addOperation(op);
  return b.setTimeout(CREATE_LIFETIME_SECONDS).build();
}

/**
 * The code that confirms creating the treasury: a hash of the transaction it will send (account,
 * sequence number, fee, how long it stays valid and every operation), so it confirms this plan and no
 * other, and is not read off the account's address.
 */
export function classicCreateToken(
  plan: ClassicCreatePlan,
  p: { readonly sequence: string; readonly baseFee: string },
): string {
  return classicPlanToken({
    source: plan.account,
    sequence: p.sequence,
    fee: p.baseFee,
    lifetimeSeconds: CREATE_LIFETIME_SECONDS,
    operations: classicCreateOperations(plan.steps),
  });
}

/** The part of Horizon's account record the plan reads. */
interface HorizonCreateRecord {
  readonly balances?: readonly {
    readonly asset_type: string;
    readonly balance?: string;
    readonly selling_liabilities?: string;
  }[];
  readonly subentry_count?: number;
  readonly num_sponsoring?: number;
  readonly num_sponsored?: number;
}

/** Read an account from Horizon as the plan needs it. */
export async function readClassicCreateCurrent(
  horizon: Horizon.Server,
  account: string,
): Promise<ClassicCreateCurrent> {
  const a = await horizon.loadAccount(account);
  const r = a as unknown as HorizonCreateRecord;
  const native = r.balances?.find((b) => b.asset_type === "native");
  return {
    info: {
      id: a.accountId(),
      sequence: a.sequenceNumber(),
      signers: a.signers.map((s) => ({ key: s.key, weight: s.weight, type: s.type })),
      thresholds: {
        low: a.thresholds.low_threshold,
        medium: a.thresholds.med_threshold,
        high: a.thresholds.high_threshold,
      },
    },
    balanceStroops: stroopsOf(native?.balance),
    subentries: r.subentry_count ?? 0,
    numSponsoring: r.num_sponsoring ?? 0,
    numSponsored: r.num_sponsored ?? 0,
    sellingLiabilitiesStroops: stroopsOf(native?.selling_liabilities),
  };
}

/**
 * The check of an account as a person gets it after a change: every ordinary signer's own account is
 * looked up, a few at a time, so a mistyped signer shows up as "has no account on the ledger".
 */
export async function checkClassicAccount(
  horizon: Horizon.Server,
  address: string,
): Promise<CheckReport> {
  const info = await loadClassicAccount(horizon, address);
  const exists = await signerAccountsExist(horizon, info);
  return checkAccount(info, exists, await loadClassicDetails(horizon, address));
}
