// Changing the signers or thresholds of a classic multisig account, as one proposal: what the
// change would leave behind, whether the signers who are there now can authorize it, which sequence
// number it takes, and what it does to the proposals that are open. Everything here is arithmetic on the account as the chain reports it; nothing is sent.
import { type Horizon, Operation, StrKey, type xdr } from "@stellar/stellar-sdk";
import { addClassicSigner, removeClassicSigner } from "../classic/operations.js";
import { readBaseReserve } from "../classic/reserve.js";
import type { SlotChunk } from "../classic/slots.js";
import type { ClassicAccountInfo, ClassicSignerInfo } from "../classic/threshold.js";
import type { Proposal } from "../proposals/model.js";
import type { ClassicState } from "../proposals/revalidate.js";
import { impactOnProposals } from "./impact.js";
import type { GovernFinding, ImpactReport } from "./types.js";

/** The most signers (other than the account's own key) an account can hold. */
export const MAX_CLASSIC_SIGNERS = 20;
/** Weights and thresholds are one byte. */
export const MAX_CLASSIC_WEIGHT = 255;
const STROOPS_PER_XLM = 10_000_000n;
/** One signer is one more subentry: half a lumen of reserve. */
const SIGNER_RESERVE = STROOPS_PER_XLM / 2n;

export interface KeyWeight {
  readonly key: string;
  readonly weight: number;
}

export interface ClassicGovernChange {
  readonly addSigners?: readonly KeyWeight[];
  readonly removeSigners?: readonly string[];
  readonly setWeights?: readonly KeyWeight[];
  readonly thresholds?: { readonly low?: number; readonly medium?: number; readonly high?: number };
  /** The weight of the account's own key. */
  readonly masterWeight?: number;
}

/** A change that cannot be made, with every reason, in plain words. Nothing was built. */
export class ClassicGovernRefused extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join(" "));
    this.name = "ClassicGovernRefused";
  }
}

/** `G...:WEIGHT`, as written on the command line. */
export function parseKeyWeight(text: string): KeyWeight {
  const m = /^([A-Z2-7]{56}):(\d{1,4})$/.exec(text.trim());
  if (!m) {
    throw new Error(
      `"${text}" is not KEY:WEIGHT. Write a G address, a colon and a weight, for example GABC...:1.`,
    );
  }
  const key = m[1] as string;
  if (!StrKey.isValidEd25519PublicKey(key)) throw new Error(`"${key}" is not a valid G address.`);
  const weight = Number(m[2]);
  if (weight > MAX_CLASSIC_WEIGHT) {
    throw new Error(`A weight is 0 to ${MAX_CLASSIC_WEIGHT}; ${weight} is too large.`);
  }
  return { key, weight };
}

type Thresholds = ClassicAccountInfo["thresholds"];

interface MutSigner {
  key: string;
  weight: number;
  type: string;
}

interface State {
  signers: MutSigner[];
  thresholds: Thresholds;
}

const clone = (a: ClassicAccountInfo): State => ({
  signers: a.signers.map((s) => ({ ...s })),
  thresholds: { ...a.thresholds },
});

const canSign = (s: { type: string }): boolean => s.type === "ed25519_public_key";

/** The weight the signers who can sign an ordinary approval add up to. */
const signingWeight = (signers: readonly ClassicSignerInfo[]): number =>
  signers.filter(canSign).reduce((n, s) => n + s.weight, 0);

/** A threshold of 0 still needs one signature of weight above 0. */
const need = (threshold: number): number => Math.max(threshold, 1);

/** One setOptions operation, kept in a form the order search can reorder and apply. */
type Atom =
  | { readonly kind: "signer"; readonly key: string; readonly weight: number }
  | {
      readonly kind: "options";
      readonly master?: number;
      readonly thresholds?: Partial<Thresholds>;
    };

function applyAtom(state: State, accountId: string, a: Atom): void {
  if (a.kind === "signer") {
    const at = state.signers.findIndex((s) => s.key === a.key);
    if (a.weight === 0) {
      if (at >= 0) state.signers.splice(at, 1);
    } else if (at >= 0) {
      (state.signers[at] as MutSigner).weight = a.weight;
    } else {
      state.signers.push({ key: a.key, weight: a.weight, type: "ed25519_public_key" });
    }
    return;
  }
  if (a.master !== undefined) {
    const at = state.signers.findIndex((s) => s.key === accountId);
    if (at >= 0) (state.signers[at] as MutSigner).weight = a.master;
    else state.signers.push({ key: accountId, weight: a.master, type: "ed25519_public_key" });
    if (a.master === 0) state.signers = state.signers.filter((s) => s.key !== accountId);
  }
  if (a.thresholds) state.thresholds = { ...state.thresholds, ...a.thresholds };
}

function atomOperation(a: Atom): xdr.Operation {
  if (a.kind === "signer") {
    return a.weight === 0 ? removeClassicSigner(a.key) : addClassicSigner(a.key, a.weight);
  }
  const t = a.thresholds ?? {};
  return Operation.setOptions({
    ...(a.master === undefined ? {} : { masterWeight: a.master }),
    ...(t.low === undefined ? {} : { lowThreshold: t.low }),
    ...(t.medium === undefined ? {} : { medThreshold: t.medium }),
    ...(t.high === undefined ? {} : { highThreshold: t.high }),
  });
}

export interface ClassicAuthorization {
  /** The weight the high threshold asks for. */
  readonly required: number;
  /** The signers that can sign now, heaviest first. */
  readonly signers: readonly KeyWeight[];
  /** The fewest signers whose weights add up to it. */
  readonly fewest: number;
  readonly possible: boolean;
  /** One plain sentence. */
  readonly text: string;
}

/** Who must approve a change of signers: the HIGH threshold of the signers there are now. */
export function classicAuthorization(account: ClassicAccountInfo): ClassicAuthorization {
  const signers = account.signers
    .filter((s) => canSign(s) && s.weight > 0)
    .map((s) => ({ key: s.key, weight: s.weight }))
    .sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
  const required = account.thresholds.high;
  let sum = 0;
  let fewest = 0;
  for (const s of signers) {
    if (sum >= need(required)) break;
    sum += s.weight;
    fewest += 1;
  }
  const possible = sum >= need(required);
  const equal = signers.length > 0 && signers.every((s) => s.weight === signers[0]?.weight);
  const who = signers.map((s) => `${s.key} (weight ${s.weight})`).join(", ");
  const text = !possible
    ? `The signers there are now add up to weight ${signingWeightOf(signers)}, and a change of signers needs ${required}: nobody can approve any change of signers on this account.`
    : equal
      ? `A change of signers needs weight ${required} (the account's high threshold): ${fewest} of the ${signers.length} signers must approve, each of weight ${signers[0]?.weight}: ${who}.`
      : `A change of signers needs weight ${required} (the account's high threshold): at least ${fewest} of the signers, whose weights add up to it: ${who}.`;
  return { required, signers, fewest, possible, text };
}

const signingWeightOf = (xs: readonly KeyWeight[]): number => xs.reduce((n, s) => n + s.weight, 0);

export interface ClassicGovernPlan {
  readonly account: string;
  readonly before: ClassicAccountInfo;
  readonly after: ClassicAccountInfo;
  /** The operations of the one transaction, in the order they run. */
  readonly operations: readonly xdr.Operation[];
  /** One plain line for each operation, in that order. */
  readonly steps: readonly string[];
  readonly authorization: ClassicAuthorization;
  /** How many signers the change adds (each raises the reserve by half a lumen). */
  readonly addedSigners: number;
  readonly findings: readonly GovernFinding[];
  /** At least one finding is critical: the change leaves the account one key from loss. */
  readonly critical: boolean;
  /** Said when the order of the operations was chosen for safety, in plain words. */
  readonly orderNote?: string;
}

function describeAtom(a: Atom, account: ClassicAccountInfo): string {
  if (a.kind === "signer") {
    const was = account.signers.find((s) => s.key === a.key)?.weight;
    if (a.weight === 0) return `Remove signer ${a.key} (weight ${was ?? "?"}).`;
    return was === undefined
      ? `Add signer ${a.key} with weight ${a.weight}.`
      : `Change the weight of ${a.key} from ${was} to ${a.weight}.`;
  }
  const parts: string[] = [];
  if (a.master !== undefined) {
    const was = account.signers.find((s) => s.key === account.id)?.weight ?? 0;
    parts.push(`the account's own key weight from ${was} to ${a.master}`);
  }
  for (const c of ["low", "medium", "high"] as const) {
    const v = a.thresholds?.[c];
    if (v !== undefined) parts.push(`the ${c} threshold from ${account.thresholds[c]} to ${v}`);
  }
  return `Change ${parts.join(", ")}.`;
}

const inRange = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_CLASSIC_WEIGHT;

/** Everything wrong with the request itself, before any arithmetic on the result. */
function validate(account: ClassicAccountInfo, c: ClassicGovernChange): string[] {
  const why: string[] = [];
  const seen = new Map<string, string>();
  const mark = (key: string, as: string): void => {
    const prior = seen.get(key);
    if (prior) why.push(`${key} is named twice (${prior} and ${as}); give each signer once.`);
    else seen.set(key, as);
  };
  const isSigner = (k: string): boolean => account.signers.some((s) => s.key === k);
  const checkKey = (k: string): boolean => {
    if (!StrKey.isValidEd25519PublicKey(k)) {
      why.push(`"${k}" is not a G address.`);
      return false;
    }
    if (k === account.id) {
      why.push(
        `${k} is the account's own key. Its weight is changed with --master-weight, not as a signer.`,
      );
      return false;
    }
    return true;
  };
  for (const s of c.addSigners ?? []) {
    if (!checkKey(s.key)) continue;
    mark(s.key, "add");
    if (!inRange(s.weight) || s.weight === 0) {
      why.push(
        `The weight of ${s.key} must be 1 to ${MAX_CLASSIC_WEIGHT} (a weight of 0 removes a signer: use --remove-signer).`,
      );
    }
    if (isSigner(s.key)) {
      why.push(`${s.key} is already a signer (use --set-weight to change its weight).`);
    }
  }
  for (const k of c.removeSigners ?? []) {
    if (!checkKey(k)) continue;
    mark(k, "remove");
    if (!isSigner(k)) why.push(`${k} is not a signer of this account, so it cannot be removed.`);
  }
  for (const s of c.setWeights ?? []) {
    if (!checkKey(s.key)) continue;
    mark(s.key, "set weight");
    if (!inRange(s.weight) || s.weight === 0) {
      why.push(
        `The new weight of ${s.key} must be 1 to ${MAX_CLASSIC_WEIGHT} (to take the signer away, use --remove-signer).`,
      );
    }
    const now = account.signers.find((x) => x.key === s.key);
    if (!now) why.push(`${s.key} is not a signer of this account (use --add-signer to add it).`);
    else if (now.weight === s.weight) why.push(`${s.key} already has weight ${s.weight}.`);
    else if (!canSign(now))
      why.push(`${s.key} is not an ordinary key signer; its weight cannot be set here.`);
  }
  if (c.masterWeight !== undefined) {
    if (!inRange(c.masterWeight)) {
      why.push(`The weight of the account's own key must be 0 to ${MAX_CLASSIC_WEIGHT}.`);
    } else {
      const now = account.signers.find((s) => s.key === account.id)?.weight ?? 0;
      if (now === c.masterWeight) why.push(`The account's own key already has weight ${now}.`);
    }
  }
  for (const k of ["low", "medium", "high"] as const) {
    const v = c.thresholds?.[k];
    if (v === undefined) continue;
    if (!inRange(v)) why.push(`The ${k} threshold must be 0 to ${MAX_CLASSIC_WEIGHT}.`);
  }
  return why;
}

/** What is wrong with the account that would be left, or worth a warning. */
function findingsOf(
  after: State,
  before: ClassicAccountInfo,
): { refusals: string[]; findings: GovernFinding[] } {
  const refusals: string[] = [];
  const findings: GovernFinding[] = [];
  const total = signingWeight(after.signers);
  const { low, medium, high } = after.thresholds;
  if (total < need(medium)) {
    refusals.push(
      `After this change the signers that can sign add up to weight ${total}, but payments need ${medium}: nobody could ever sign a payment from this account again. Refused.`,
    );
  }
  if (total < need(high)) {
    refusals.push(
      `After this change the signers that can sign add up to weight ${total}, but changing signers needs ${high}: the signer list could never be changed again, and the account could never be repaired. Refused.`,
    );
  }
  if (refusals.length > 0) return { refusals, findings };
  if (total < need(low)) {
    findings.push({
      code: "classic-low-unreachable",
      severity: "warning",
      message: `The low threshold (${low}) is above what the signers add up to (${total}): a revocation of an open proposal (carried revoke) could not be approved.`,
    });
  }
  const signing = after.signers.filter((s) => canSign(s) && s.weight > 0);
  const lossOf = (needed: number): string[] =>
    signing.filter((s) => total - s.weight < need(needed)).map((s) => s.key);
  const govLoss = lossOf(high);
  if (govLoss.length > 0) {
    findings.push({
      code: "classic-one-key-from-loss",
      severity: "critical",
      message:
        signing.length === 1
          ? `Only one signer would be left that can authorize a change of signers (${govLoss[0]}). Losing that key would lock the signer list for good.`
          : `The signers add up to weight ${total} and a change of signers needs ${high}: losing ${govLoss.length === 1 ? `the key ${govLoss[0]}` : `any one of ${govLoss.join(", ")}`} would leave the weight below that, and nobody could change the signers again.`,
    });
  }
  const payLoss = lossOf(medium);
  if (payLoss.length > 0 && govLoss.length === 0) {
    findings.push({
      code: "classic-payments-one-key",
      severity: "warning",
      message: `Losing ${payLoss.length === 1 ? `the key ${payLoss[0]}` : `any one of ${payLoss.join(", ")}`} would stop payments (the medium threshold ${medium} could no longer be reached), though the signers could still be changed.`,
    });
  }
  if (signing.length > 1) {
    const reachAlone = (t: number): boolean => signing.some((s) => s.weight >= need(t));
    const wasAlone = (t: number): boolean =>
      before.signers.some((s) => canSign(s) && s.weight >= need(t));
    if (reachAlone(high) && !wasAlone(before.thresholds.high)) {
      findings.push({
        code: "classic-one-key-governs",
        severity: "warning",
        message: `One key alone can now reach the high threshold (${high}): it could change the signers by itself.`,
      });
    }
    if (reachAlone(medium) && !wasAlone(before.thresholds.medium)) {
      findings.push({
        code: "classic-one-key-pays",
        severity: "warning",
        message: `One key alone can now reach the medium threshold (${medium}): it could approve payments by itself.`,
      });
    }
  }
  return { refusals, findings };
}

/**
 * Plan the change of an account's signers and thresholds. Throws `ClassicGovernRefused` with every
 * reason when the request is not valid, when the signers there are now cannot authorize it, when no
 * order of its operations stays authorized from start to finish, or when the account it would leave
 * could not be used (payments or the signer list out of reach).
 */
export function planClassicGovern(
  account: ClassicAccountInfo,
  change: ClassicGovernChange,
): ClassicGovernPlan {
  const why = validate(account, change);
  if (why.length > 0) throw new ClassicGovernRefused(why);

  const atoms: Atom[] = [];
  for (const s of change.addSigners ?? [])
    atoms.push({ kind: "signer", key: s.key, weight: s.weight });
  for (const s of change.setWeights ?? [])
    atoms.push({ kind: "signer", key: s.key, weight: s.weight });
  for (const k of change.removeSigners ?? []) atoms.push({ kind: "signer", key: k, weight: 0 });
  // A threshold that already has the value asked for is left out of the change.
  const t: { low?: number; medium?: number; high?: number } = {};
  for (const k of ["low", "medium", "high"] as const) {
    const v = change.thresholds?.[k];
    if (v !== undefined && v !== account.thresholds[k]) t[k] = v;
  }
  const hasThresholds = t.low !== undefined || t.medium !== undefined || t.high !== undefined;
  if (atoms.length === 0 && !hasThresholds && change.masterWeight === undefined) {
    throw new ClassicGovernRefused([
      change.thresholds
        ? `Nothing to change: the thresholds already are low ${account.thresholds.low}, medium ${account.thresholds.medium}, high ${account.thresholds.high}.`
        : "Nothing to change: give a signer or a threshold to change.",
    ]);
  }

  const finalState = clone(account);
  const combined: Atom | undefined =
    hasThresholds || change.masterWeight !== undefined
      ? {
          kind: "options",
          ...(change.masterWeight === undefined ? {} : { master: change.masterWeight }),
          ...(hasThresholds ? { thresholds: t } : {}),
        }
      : undefined;
  for (const a of [...atoms, ...(combined ? [combined] : [])]) applyAtom(finalState, account.id, a);

  const addedSigners = finalState.signers.filter(
    (s) => s.key !== account.id && !account.signers.some((x) => x.key === s.key),
  ).length;
  const count = finalState.signers.filter((s) => s.key !== account.id).length;
  if (count > MAX_CLASSIC_SIGNERS) {
    throw new ClassicGovernRefused([
      `An account holds at most ${MAX_CLASSIC_SIGNERS} signers besides its own key; this would leave ${count}.`,
    ]);
  }

  const authorization = classicAuthorization(account);
  if (!authorization.possible) throw new ClassicGovernRefused([authorization.text]);

  const verdict = findingsOf(finalState, account);
  if (verdict.refusals.length > 0) throw new ClassicGovernRefused(verdict.refusals);

  // The signers' operations first (those that give power before those that take it away), then the one
  // setOptions for the thresholds and the account's own key. The network checks every operation of a
  // transaction against the account as it was when the transaction started (observed on testnet: a
  // signer removed by the first operation still counts for the second), so the order does not decide
  // whether the signers there are now can authorize it: the high threshold they have now does.
  const own = (k: string): number => account.signers.find((x) => x.key === k)?.weight ?? 0;
  const gives = atoms.filter((a) => a.kind === "signer" && a.weight > own(a.key));
  const takes = atoms.filter((a) => !(a.kind === "signer" && a.weight > own(a.key)));
  const order: Atom[] = [...gives, ...takes, ...(combined ? [combined] : [])];

  const after: ClassicAccountInfo = {
    id: account.id,
    signers: finalState.signers,
    thresholds: finalState.thresholds,
  };
  const orderNote =
    order.length > 1
      ? "One transaction: every change or none. Every operation is checked against the account as it is when the transaction starts, so the order does not change who must approve."
      : undefined;
  return {
    account: account.id,
    before: account,
    after,
    operations: order.map(atomOperation),
    steps: order.map((a) => describeAtom(a, account)),
    authorization,
    addedSigners,
    findings: verdict.findings,
    critical: verdict.findings.some((f) => f.severity === "critical"),
    ...(orderNote ? { orderNote } : {}),
  };
}

/** The account as plain lines: each signer with its weight, then the thresholds. */
export function describeClassicAccount(a: ClassicAccountInfo): string[] {
  const signers = [...a.signers].sort((x, y) => y.weight - x.weight || x.key.localeCompare(y.key));
  return [
    ...signers.map(
      (s) =>
        `  ${s.key}  weight ${s.weight}${s.key === a.id ? "  (the account's own key)" : ""}${canSign(s) ? "" : `  (${s.type}: cannot sign an approval)`}`,
    ),
    `  thresholds: low ${a.thresholds.low}, medium ${a.thresholds.medium} (payments), high ${a.thresholds.high} (signers and thresholds)`,
  ];
}

const live = (c: SlotChunk, now: number): boolean =>
  !c.closed &&
  c.state !== "executed" &&
  c.state !== "consumed" &&
  c.state !== "failed" &&
  c.maxTime > now;

const refOf = (c: { proposal: string; chunk: number }): string =>
  `${c.proposal.slice(0, 12)} chunk ${c.chunk}`;

export interface GovernSlotPlan {
  /** The sequence number the change's transaction uses. */
  readonly sequence: bigint;
  /** The account sequence to build on (the transaction takes this plus one). */
  readonly baseSequence: bigint;
  readonly afterOpen: boolean;
  /** Chunks that stop being able to run when the change runs. */
  readonly kills: readonly SlotChunk[];
  /** Chunks on later numbers: still valid, and they follow the change. */
  readonly stays: readonly SlotChunk[];
  /** Chunks the change waits for, when it is built after them. */
  readonly runsFirst: readonly SlotChunk[];
  readonly lines: readonly string[];
}

/**
 * Which sequence number the change takes and what that does to the open chunks. By default it takes
 * the account's next number, so a chunk on that number dies when it runs (only one transaction can
 * use a number) and chunks behind it stay valid and move up. With `afterOpen` it takes the number
 * after every live open chunk and waits for them: nothing dies, but it cannot run if one of them is
 * abandoned (the same ways out as `carried slots`).
 */
export function planGovernSlot(
  open: readonly SlotChunk[],
  accountSequence: bigint,
  now: number,
  afterOpen: boolean,
): GovernSlotPlan {
  const above = open.filter((c) => c.sequence > accountSequence && live(c, now));
  let top = accountSequence;
  for (const c of above) if (!c.closed && c.sequence > top) top = c.sequence;
  const sequence = afterOpen ? top + 1n : accountSequence + 1n;
  const kills = above.filter((c) => c.sequence === sequence);
  const stays = above.filter((c) => c.sequence > sequence);
  const runsFirst = afterOpen ? above.filter((c) => !c.closed) : [];
  const lines: string[] = [];
  lines.push(
    afterOpen
      ? `The change is built after the open proposals, on sequence number ${sequence} (the account is at ${accountSequence}). It waits for every open chunk below to run first; if one is abandoned, the change cannot run (see carried slots for the ways out).`
      : `The change takes the account's next sequence number, ${sequence} (the account is at ${accountSequence}).`,
  );
  if (kills.length > 0) {
    lines.push(
      `It shares sequence number ${sequence} with ${[...new Set(kills.map(refOf))].join(", ")}: only one transaction can use a number, so when the change runs ${kills.length === 1 ? "that chunk" : "those chunks"} can never be submitted${kills.some((k) => k.closed) ? " (a cancelled proposal's signed copy is dead too)" : ""}; its proposal must be made again. To keep ${kills.length === 1 ? "it" : "them"}, add --after-open: the change then runs after them.`,
    );
  } else if (!afterOpen) {
    lines.push("No open proposal uses that number, so nothing is killed.");
  }
  if (stays.length > 0) {
    lines.push(
      `Still valid, with their signatures: ${[...new Set(stays.map(refOf))].join(", ")} (on later numbers; they follow the change).`,
    );
  }
  if (runsFirst.length > 0) {
    lines.push(
      `Runs first, unaffected by the change: ${[...new Set(runsFirst.map(refOf))].join(", ")}.`,
    );
  }
  return { sequence, baseSequence: sequence - 1n, afterOpen, kills, stays, runsFirst, lines };
}

/**
 * What the change does to every open proposal, judged by the same check the pool runs: the account
 * with the new signers and thresholds, and with the sequence number of the change's own transaction
 * (so a proposal at or below it is reported dead). Built after the open proposals, the change cannot
 * touch them (they run first), so only that is said. Nothing is applied or stored.
 */
export function classicGovernImpact(
  proposals: readonly Proposal[],
  now: ClassicState,
  plan: ClassicGovernPlan,
  slot: GovernSlotPlan,
): ImpactReport {
  const caveats = [
    "A removed signer's approvals stop counting when the change has run; they count again only if that key is added back (they bind to the key).",
  ];
  if (slot.afterOpen) {
    const report = impactOnProposals(proposals, now, now, caveats);
    return {
      ...report,
      items: report.items.map((i) => ({
        ...i,
        effect: i.effect === "unknown" ? "unknown" : ("unaffected" as const),
        detail:
          i.effect === "unknown"
            ? i.detail
            : "it runs before the change (the change waits for it), so the change does not touch it",
      })),
    };
  }
  const hypothetical: ClassicState = {
    now: now.now,
    account: {
      id: plan.after.id,
      signers: plan.after.signers,
      thresholds: plan.after.thresholds,
      sequence: slot.sequence.toString(),
    },
  };
  return impactOnProposals(proposals, now, hypothetical, caveats);
}

/** A reserve warning when the account does not hold enough lumens over its reserve for the signers added. */
export function signerReserveFinding(
  availableStroops: bigint,
  added: number,
  feeStroops: bigint,
): GovernFinding | undefined {
  if (added <= 0) return undefined;
  const needed = SIGNER_RESERVE * BigInt(added) + feeStroops;
  if (availableStroops >= needed) return undefined;
  const xlm = (n: bigint): string => {
    const whole = n / STROOPS_PER_XLM;
    const frac = (n % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
  };
  return {
    code: "classic-reserve-short",
    severity: "warning",
    message: `Each signer added raises the account's reserve by 0.5 XLM. The account holds ${xlm(availableStroops < 0n ? 0n : availableStroops)} XLM above its reserve and this needs ${xlm(needed)} XLM (with the fee): the transaction would fail for lack of reserve. Fund the account first.`,
  };
}

/** The part of a Horizon account record that decides what the account can still spend. */
export interface SpendableRecord {
  readonly balances?: readonly {
    readonly asset_type: string;
    readonly balance?: string;
    readonly selling_liabilities?: string;
  }[];
  readonly subentry_count?: number;
  readonly num_sponsoring?: number;
  readonly num_sponsored?: number;
}

const stroopsOf = (t: string | undefined): bigint => {
  const [whole = "0", frac = ""] = (t ?? "0").split(".");
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0").slice(0, 7));
};

/** Stroops an account holds above its reserve and its offers: what it can still spend. */
export function classicSpendable(a: SpendableRecord, baseReserve: bigint): bigint {
  const native = a.balances?.find((b) => b.asset_type === "native");
  const entries =
    2n +
    BigInt(a.subentry_count ?? 0) +
    BigInt(a.num_sponsoring ?? 0) -
    BigInt(a.num_sponsored ?? 0);
  return (
    stroopsOf(native?.balance) - stroopsOf(native?.selling_liabilities) - entries * baseReserve
  );
}

/** Read an account and say what it can still spend, with the base reserve the network sets now. */
export async function readClassicSpendable(horizon: Horizon.Server, id: string): Promise<bigint> {
  const a = (await horizon.loadAccount(id)) as unknown as SpendableRecord;
  return classicSpendable(a, await readBaseReserve(horizon));
}
