import { approvalSigner, classicDelegateShortfall } from "../accounts/approvals.js";
import { approverName } from "../accounts/approver.js";
import { describeProposal } from "../accounts/decode.js";
import { setterRuleProblems } from "../accounts/decode-governance.js";
import {
  checkPayoutFits,
  formatUnits,
  type Headroom,
  type UnitFormat,
} from "../accounts/headroom.js";
import type { WasmHashes } from "../accounts/pins.js";
import {
  type ContextSummary,
  type SmartProposal,
  verifySmartProposal,
} from "../accounts/proposal.js";
import { approvalsRequired, hasLimit, type RuleView, type Scope } from "../accounts/rules.js";
import { signerId } from "../accounts/signers.js";
import {
  type ClassicProposal,
  parseClassicProposal,
  verifyClassicSignature,
} from "../classic/proposal.js";
import {
  type ClassicAccountInfo,
  type ThresholdCategory,
  transactionCategory,
} from "../classic/threshold.js";
import {
  type ApprovalRecord,
  type ChunkRecord,
  delegatedExpiry,
  isClassicChunk,
  isSmartChunk,
  type Proposal,
} from "./model.js";
import { spendingTotals } from "./spending.js";

/** What a smart treasury looks like right now, as far as approvals are concerned. */
export interface SmartState {
  readonly ledger: number;
  /** Close time (seconds) of that ledger, when the node reported it. */
  readonly closeTime?: number;
  /** Code hash of the account right now. */
  readonly wasmHash: string;
  readonly rules: readonly RuleView[];
  /** Spending headroom by rule id, for rules that carry a limit. */
  readonly headroom?: Readonly<Record<number, Headroom>>;
  readonly units?: Readonly<Record<string, UnitFormat>>;
  /**
   * Current records of classic accounts used as Delegated signers (G address to account), so the
   * threshold of a multisig delegate is checked again now. Without a record the delegate is not rechecked.
   */
  readonly delegateAccounts?: Readonly<Record<string, ClassicAccountInfo>>;
  /** The wasm hash each contract of the treasury runs now, for the decode's comparison with the pins. */
  readonly wasmHashes?: WasmHashes;
}

/** What a classic treasury looks like right now. */
export interface ClassicState {
  /** Unix seconds. */
  readonly now: number;
  readonly account: ClassicAccountInfo & { readonly sequence: string };
}

export type RevalidationState = SmartState | ClassicState;

export interface RevalidationFinding {
  /** `block`: the chunk cannot run as it is. `warning`: read before going on. `info`: for the record. */
  readonly severity: "block" | "warning" | "info";
  readonly code: string;
  /** True when no later change of the treasury can undo it (use a new proposal). */
  readonly permanent: boolean;
  readonly message: string;
}

export type ApprovalCode =
  | "counts"
  | "signer-removed"
  | "weight-zero"
  | "bad-signature"
  | "approval-expired"
  | "delegate-below-threshold"
  | "chunk-executed";

export interface ApprovalStanding {
  /** Index into `proposal.approvals`. */
  readonly record: number;
  readonly chunk: number;
  readonly signer: string;
  readonly counts: boolean;
  readonly code: ApprovalCode;
  readonly message: string;
  /** The signer left and is back: the old signature counts again because it binds to the key. */
  readonly revived: boolean;
}

export interface RuleStanding {
  /** Smart: the rule id. Classic: the threshold category stands in as -1. */
  readonly ruleId: number;
  readonly label: string;
  /** Approvals (smart) or weight (classic) needed, or null when only the network can tell. */
  readonly required: number | null;
  readonly counted: number;
  readonly met: boolean;
}

export interface ChunkRevalidation {
  readonly index: number;
  readonly executed: boolean;
  /** No blocking finding and every rule met. */
  readonly ready: boolean;
  readonly findings: readonly RevalidationFinding[];
  readonly rules: readonly RuleStanding[];
  readonly approvals: readonly ApprovalStanding[];
  /** Indexes into `proposal.approvals` that may be attached at execution. */
  readonly usable: readonly number[];
  /** Classic: an earlier chunk has to run first. */
  readonly waitingForEarlier: boolean;
}

export interface Revalidation {
  /** Ledger (smart) or unix seconds (classic) the check was made at. */
  readonly at: number;
  readonly chunks: readonly ChunkRevalidation[];
  /** Every chunk that has not executed is ready, and nothing holds the proposal. */
  readonly ready: boolean;
  /** Some chunk that has not executed can never run (permanent block). */
  readonly invalid: boolean;
  /** Some chunk that has not executed is past its expiry. */
  readonly expired: boolean;
  /** Findings that apply to the proposal as a whole (spending limit, revived approvals). */
  readonly findings: readonly RevalidationFinding[];
  /**
   * A temporary block that can clear without a new proposal: spending headroom, a time bound not yet
   * reached, a rule whose end has passed (a renewal lifts it). Approvals are kept while held.
   */
  readonly held: boolean;
}

const isSmartState = (s: RevalidationState): s is SmartState => "ledger" in s;

const find = (
  severity: RevalidationFinding["severity"],
  code: string,
  permanent: boolean,
  message: string,
): RevalidationFinding => ({ severity, code, permanent, message });

function scopeCovers(scope: Scope, ctx: ContextSummary): boolean {
  if (scope.kind === "default") return true;
  if (scope.kind === "call") return scope.contract === ctx.contract;
  return false;
}

interface SmartChunkCheck {
  readonly chunk: ChunkRecord;
  readonly findings: RevalidationFinding[];
  readonly rules: RuleStanding[];
  readonly approvals: ApprovalStanding[];
  readonly usable: number[];
}

/** One approval's standing, with the fields every standing shares filled in. */
function standingOf(
  record: number,
  chunk: number,
  signer: string,
  code: ApprovalCode,
  message: string,
  revived = false,
): ApprovalStanding {
  return { record, chunk, signer, counts: code === "counts", code, revived, message };
}

/**
 * What the chain's rules say about the ledger the chunk was made for: its own expiry, the treasury's
 * code, and each rule it is approved under (still there, in force, still covering the call).
 * `held` is true when the only thing in the way is a rule whose end has passed: a renewal of the
 * rule clears it, so it holds the chunk instead of ending it.
 */
function smartRuleFindings(
  s: SmartProposal,
  state: SmartState,
  /** Every chunk before this one has run, so the rules now are the rules this chunk was made for. */
  isNext: boolean,
): { findings: RevalidationFinding[]; usedRules: RuleView[]; held: boolean } {
  const findings: RevalidationFinding[] = [];
  const usedRules: RuleView[] = [];
  let held = false;
  if (state.ledger >= s.expiryLedger) {
    findings.push(
      find(
        "block",
        "expired",
        true,
        `The proposal expired at ledger ${s.expiryLedger}; the network is at ${state.ledger}.`,
      ),
    );
  }
  if (state.wasmHash !== s.wasmHash) {
    findings.push(
      find(
        "block",
        "code-replaced",
        true,
        `The treasury's code changed from ${s.wasmHash.slice(0, 12)} to ${state.wasmHash.slice(0, 12)} since this proposal was made. It must be made again.`,
      ),
    );
  }
  const { contexts } = verifySmartProposal(s);
  // A policy setter carries the rule it is for and the policy trusts it. Drafted before the rule
  // changed, that struct is a rule the account no longer has, and nothing later brings it back; a
  // chunk further down the list is read when its turn comes, after the chunks before it have run.
  const stale = isNext ? contexts.flatMap((c) => setterRuleProblems(c, state.rules)) : [];
  if (stale.length > 0) {
    findings.push(
      find(
        "block",
        "policy-rule-stale",
        true,
        `The rule inside this call is not the rule the treasury stores now: ${stale.join("; ")}. The policy would trust the old rule, so this call would be checked against something the treasury does not have. It must be made again.`,
      ),
    );
  }
  // What this chunk does to the rules, applied to the rules as they are now: another proposal may
  // have run since this one was drafted, and two changes that are each safe alone can leave the
  // treasury with no way to change itself. Only the chunk whose turn it is runs on today's rules.
  if (isNext) {
    const lockout = describeProposal(s, undefined, {
      rules: state.rules,
      ledger: state.ledger,
      ...(state.closeTime === undefined ? {} : { closeTime: state.closeTime }),
    }).warnings.find((w) => w.code === "lockout");
    if (lockout) {
      findings.push(
        find(
          "block",
          "lockout",
          true,
          `${lockout.message} Another change has run since this was drafted, so it must be made again.`,
        ),
      );
    }
  }
  for (const id of new Set(s.ruleIds)) {
    const rule = state.rules.find((r) => r.id === id);
    if (!rule) {
      findings.push(
        find(
          "block",
          "rule-removed",
          true,
          `Rule ${id}, which this proposal is approved under, no longer exists.`,
        ),
      );
      continue;
    }
    usedRules.push(rule);
    // The transaction lands in a later ledger than the one just read, so a rule that ends at the
    // current ledger is already too late.
    if (rule.validUntil !== null && state.ledger >= rule.validUntil) {
      held = true;
      findings.push(
        find(
          "block",
          "rule-expired",
          false,
          `Held: rule ${id} "${rule.name}" expired at ledger ${rule.validUntil}. The approvals are kept; extending the rule's end lifts the hold.`,
        ),
      );
    }
    contexts.forEach((ctx, i) => {
      if (s.ruleIds[i] === id && !scopeCovers(rule.scope, ctx)) {
        findings.push(
          find(
            "block",
            "rule-scope-changed",
            true,
            `Rule ${id} "${rule.name}" no longer covers the call ${ctx.function} on ${ctx.contract.slice(0, 6)}...; the proposal would be refused.`,
          ),
        );
      }
    });
  }
  return { findings, usedRules, held };
}

const approvalSignerId = (rec: ApprovalRecord): string => {
  if (rec.data.scheme !== "smart") throw new Error("Unexpected approval record");
  return signerId(approvalSigner(rec.data.approval));
};

/** Whether one smart approval counts right now, and if not why. */
function smartApprovalStanding(
  rec: ApprovalRecord,
  record: number,
  chunk: number,
  usedRules: readonly RuleView[],
  state: SmartState,
): ApprovalStanding {
  if (rec.data.scheme !== "smart") throw new Error("Unexpected approval record");
  const approval = rec.data.approval;
  const id = approvalSignerId(rec);
  const lapsedAt = delegatedExpiry(approval);
  if (lapsedAt !== undefined && state.ledger >= lapsedAt) {
    return standingOf(
      record,
      chunk,
      rec.signer,
      "approval-expired",
      `Does not count: this delegate's signed entry stopped being valid at ledger ${lapsedAt}; the network is at ${state.ledger}. The signer has to approve again.`,
    );
  }
  const delegateAccount =
    approval.kind === "delegated" ? state.delegateAccounts?.[approval.address] : undefined;
  const shortfall =
    approval.kind === "delegated" && delegateAccount
      ? classicDelegateShortfall(approval, delegateAccount)
      : undefined;
  if (shortfall !== undefined) {
    return standingOf(
      record,
      chunk,
      rec.signer,
      "delegate-below-threshold",
      `Does not count: ${shortfall}. The signer has to approve again.`,
    );
  }
  // The account refuses a signature only from a signer who is in none of the rules the call uses;
  // each rule counts the signers it holds itself.
  const inRules = usedRules.filter((r) => r.signers.some((x) => signerId(x) === id));
  const names = usedRules.map((r) => r.id).join(", ");
  if (inRules.length > 0) {
    let revived = rec.lapsedAt !== undefined;
    for (const r of inRules) {
      const was = rec.seenSignerIds?.[String(r.id)];
      const at = r.signers.findIndex((x) => signerId(x) === id);
      const now = r.signerIds?.[at];
      if (was !== undefined && now !== undefined && was !== now) revived = true;
    }
    return standingOf(
      record,
      chunk,
      rec.signer,
      "counts",
      revived
        ? `Counts again: this signer was removed from a rule after approving and added back. The signature belongs to the key, not to the signer entry, so it is valid again. Check that you still want it to count.`
        : "Counts.",
      revived,
    );
  }
  return standingOf(
    record,
    chunk,
    rec.signer,
    "signer-removed",
    `Does not count: the signer is no longer in ${usedRules.length === 1 ? `rule ${names}` : `rules ${names}`}. It is left out of the execution because attaching it would make the network refuse the call.`,
  );
}

function smartChunk(
  p: Proposal,
  chunk: ChunkRecord,
  state: SmartState,
  isNext: boolean,
): SmartChunkCheck & { held: boolean } {
  const { findings, usedRules, held } = smartRuleFindings(
    chunk.signable as SmartProposal,
    state,
    isNext,
  );
  const standings: ApprovalStanding[] = [];
  const usable: number[] = [];
  p.approvals.forEach((rec, record) => {
    if (rec.chunk !== chunk.index || rec.data.scheme !== "smart") return;
    const standing = smartApprovalStanding(rec, record, chunk.index, usedRules, state);
    standings.push(standing);
    if (standing.counts) usable.push(record);
  });
  const counting = new Set(
    standings
      .filter((a) => a.counts)
      .map((a) => approvalSignerId(p.approvals[a.record] as ApprovalRecord)),
  );
  const rules: RuleStanding[] = usedRules.map((r) => {
    const required = approvalsRequired(r);
    const counted = r.signers.filter((x) => counting.has(signerId(x))).length;
    return {
      ruleId: r.id,
      label: `rule ${r.id} "${r.name}"`,
      required,
      counted,
      // Unknown means this code cannot tell how many approvals the policy wants (weighted or
      // unrecognized): it is never shown as met, whatever is counted.
      met: required !== null && counted >= required,
    };
  });
  for (const r of rules) {
    if (r.required === null) {
      findings.push(
        find(
          "block",
          "unknown-requirement",
          false,
          `How many approvals ${r.label} needs cannot be worked out here (its policy is weighted or not recognized), so this chunk is not shown as ready.`,
        ),
      );
    }
  }
  return { chunk, findings, rules, approvals: standings, usable, held };
}

function classicChunk(
  p: Proposal,
  chunk: ChunkRecord,
  state: ClassicState,
  executedBefore: boolean,
): SmartChunkCheck & { waiting: boolean; held: boolean } {
  const s = chunk.signable as ClassicProposal;
  const tx = parseClassicProposal(s);
  const findings: RevalidationFinding[] = [];
  let held = false;
  let waiting = false;
  if (s.maxTime !== 0 && state.now > s.maxTime) {
    findings.push(
      find(
        "block",
        "expired",
        true,
        `The time bound of this transaction passed at ${new Date(s.maxTime * 1000).toISOString()}.`,
      ),
    );
  }
  if (s.minTime !== 0 && state.now < s.minTime) {
    held = true;
    findings.push(
      find(
        "block",
        "not-yet-valid",
        false,
        `The transaction becomes valid at ${new Date(s.minTime * 1000).toISOString()}.`,
      ),
    );
  }
  const txSeq = BigInt(s.sequence);
  const acctSeq = BigInt(state.account.sequence);
  if (txSeq <= acctSeq) {
    findings.push(
      find(
        "block",
        "sequence-moved",
        true,
        `This transaction uses sequence number ${s.sequence}, but the account is already at ${state.account.sequence}: another transaction used that number first, so this one can never run. Make the proposal again.`,
      ),
    );
  } else if (txSeq > acctSeq + 1n) {
    waiting = true;
    if (!executedBefore) {
      findings.push(
        find(
          "info",
          "waiting-for-earlier",
          false,
          `This transaction uses sequence ${s.sequence} and the account is at ${state.account.sequence}: the ones before it must run first.`,
        ),
      );
    }
  }
  const standings: ApprovalStanding[] = [];
  const counted: { key: string; weight: number }[] = [];
  const usable: number[] = [];
  p.approvals.forEach((rec, record) => {
    if (rec.chunk !== chunk.index || rec.data.scheme !== "classic") return;
    const key = rec.data.signature.publicKey;
    const signer = state.account.signers.find(
      (x) => x.key === key && x.type === "ed25519_public_key",
    );
    let standing: ApprovalStanding;
    if (!verifyClassicSignature(s, rec.data.signature)) {
      standing = {
        record,
        chunk: chunk.index,
        signer: key,
        counts: false,
        code: "bad-signature",
        revived: false,
        message: "Does not count: the signature does not verify against this transaction.",
      };
    } else if (!signer) {
      standing = {
        record,
        chunk: chunk.index,
        signer: key,
        counts: false,
        code: "signer-removed",
        revived: false,
        message: "Does not count: this key is no longer a signer of the account.",
      };
    } else if (signer.weight === 0) {
      standing = {
        record,
        chunk: chunk.index,
        signer: key,
        counts: false,
        code: "weight-zero",
        revived: false,
        message: "Does not count: this key has weight 0.",
      };
    } else {
      const revived = rec.lapsedAt !== undefined;
      standing = {
        record,
        chunk: chunk.index,
        signer: key,
        counts: true,
        code: "counts",
        revived,
        message: revived
          ? `Counts again: this key was removed from the account after signing and added back. A signature belongs to the key and the transaction, so it is valid again (weight ${signer.weight}). Check that you still want it to count.`
          : `Counts with weight ${signer.weight}.`,
      };
      counted.push({ key, weight: signer.weight });
      usable.push(record);
    }
    standings.push(standing);
  });
  const category: ThresholdCategory = transactionCategory(tx);
  const required = state.account.thresholds[category];
  const collected = counted.reduce((n, c) => n + c.weight, 0);
  const rules: RuleStanding[] = [
    {
      ruleId: -1,
      label: `the ${category} threshold`,
      required,
      counted: collected,
      met: collected >= required && collected > 0,
    },
  ];
  return { chunk, findings, rules, approvals: standings, usable, waiting, held };
}

/**
 * Decide, from a proposal and the treasury's current state, which approvals still count and
 * whether each chunk can run. Pure: nothing is read from the network here. Signatures are checked
 * for classic proposals (cheap and synchronous); smart approvals were verified when they were added and are verified
 * again, with the network's own check, when the transaction is simulated.
 */
export function revalidateProposal(p: Proposal, state: RevalidationState): Revalidation {
  const chunks: ChunkRevalidation[] = [];
  const top: RevalidationFinding[] = [];
  let held = false;
  let executedBefore = true;
  for (const chunk of p.chunks) {
    if (chunk.state === "executed") {
      chunks.push({
        index: chunk.index,
        executed: true,
        ready: false,
        findings: [],
        rules: [],
        approvals: [],
        usable: [],
        waitingForEarlier: false,
      });
      continue;
    }
    let check: SmartChunkCheck;
    let waiting = false;
    if (p.kind === "smart" && isSmartState(state) && isSmartChunk(chunk.signable)) {
      const c = smartChunk(p, chunk, state, executedBefore);
      check = c;
      if (c.held) held = true;
    } else if (p.kind === "classic" && !isSmartState(state) && isClassicChunk(chunk.signable)) {
      const c = classicChunk(p, chunk, state, executedBefore);
      check = c;
      waiting = c.waiting;
      if (c.held) held = true;
    } else {
      throw new Error("The treasury state is not of the same kind as the proposal");
    }
    executedBefore = false;
    const blocked = check.findings.some((f) => f.severity === "block");
    chunks.push({
      index: chunk.index,
      executed: false,
      ready: !blocked && check.rules.length > 0 && check.rules.every((r) => r.met),
      findings: check.findings,
      rules: check.rules,
      approvals: check.approvals,
      usable: check.usable,
      waitingForEarlier: waiting,
    });
  }

  if (p.kind === "smart" && isSmartState(state)) {
    for (const f of spendingFindings(p, state)) {
      top.push(f);
      if (f.severity === "block") held = true;
    }
  }
  const revivedSigners = new Set<string>();
  for (const c of chunks) {
    for (const a of c.approvals) {
      if (!a.revived || revivedSigners.has(a.signer)) continue;
      revivedSigners.add(a.signer);
      top.push(
        find("warning", "approval-revived", false, `${approverName(a.signer)}: ${a.message}`),
      );
    }
  }

  const open = chunks.filter((c) => !c.executed);
  const permanent = (c: ChunkRevalidation): boolean =>
    c.findings.some((f) => f.severity === "block" && f.permanent);
  const at = isSmartState(state) ? state.ledger : state.now;
  return {
    at,
    chunks,
    ready:
      open.length > 0 &&
      !held &&
      open.every(
        (c) =>
          !c.findings.some((f) => f.severity === "block") &&
          c.rules.length > 0 &&
          c.rules.every((r) => r.met),
      ),
    invalid: open.some((c) => permanent(c) && !c.findings.some((f) => f.code === "expired")),
    expired: open.some((c) => c.findings.some((f) => f.code === "expired")),
    findings: top,
    held,
  };
}

/** The spending limit check for the chunks that have not run, against the live headroom. */
function spendingFindings(p: Proposal, state: SmartState): RevalidationFinding[] {
  if (!state.headroom) return [];
  const open = p.chunks.filter((c) => c.state !== "executed" && isSmartChunk(c.signable));
  const out: RevalidationFinding[] = [];
  for (const t of spendingTotals(open.map((c) => c.signable as SmartProposal))) {
    const room = state.headroom[t.ruleId];
    const rule = state.rules.find((r) => r.id === t.ruleId);
    if (!room || (rule && !hasLimit(rule))) continue;
    const unit = state.units?.[t.token] ?? {};
    const fit = checkPayoutFits(room, t.amount, unit);
    if (!fit.fits) {
      out.push(
        find(
          "block",
          "exceeds-spending-limit",
          false,
          `The chunks still to run spend ${formatUnits(t.amount, unit)} under rule ${t.ruleId}. ${fit.message}`,
        ),
      );
    }
  }
  return out;
}

/**
 * How many approvals the most demanding rule of the chunks still to run needs, or null when that
 * is not known (a rule only the network can count). Used for messages like "2 of 3".
 */
export function approvalsNeeded(rv: Revalidation): number | null {
  let need = 0;
  let any = false;
  for (const c of rv.chunks) {
    if (c.executed) continue;
    for (const r of c.rules) {
      if (r.required === null) return null;
      any = true;
      need = Math.max(need, r.required);
    }
  }
  return any ? need : null;
}
