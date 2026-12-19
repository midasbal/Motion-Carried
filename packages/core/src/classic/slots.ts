import type { ChunkState } from "../proposals/model.js";

/**
 * Sequence slots of a classic treasury.
 *
 * Every transaction of a classic account carries a sequence number, and the network accepts it
 * only when it is exactly the account's current number plus one. So the open proposals of one
 * treasury are not independent: the next transaction to run takes slot 1, a transaction on slot 3
 * cannot run until slots 1 and 2 have been used, and two transactions on the same slot exclude
 * each other (whichever runs first makes the other unusable for good). This module reads the open
 * proposals and says, for each chunk, which slot it is on and what it waits on.
 */
export interface SlotChunk {
  readonly proposal: string;
  /** 1-based chunk number within the proposal. */
  readonly chunk: number;
  readonly sequence: bigint;
  readonly maxTime: number;
  /** State the pool holds for the chunk. */
  readonly state: ChunkState;
  /** The proposal was cancelled, withdrawn, invalidated or expired. */
  readonly closed?: boolean;
}

export type SlotStatus =
  "next" | "waits" | "competes" | "taken" | "expired" | "executed" | "closed";

export interface SlotRow extends SlotChunk {
  /** Distance from the account's sequence number: 1 is the next transaction that can run. */
  readonly slot: number;
  readonly status: SlotStatus;
  /** Other open chunks on the same sequence number. */
  readonly rivals: readonly string[];
  /** Plain sentence: what this chunk is waiting on, or why it can no longer run. */
  readonly message: string;
}

const ref = (c: { proposal: string; chunk: number }): string =>
  `${c.proposal.slice(0, 12)} chunk ${c.chunk}`;

export function slotsOf(
  chunks: readonly SlotChunk[],
  accountSequence: bigint,
  now: number,
): SlotRow[] {
  const live = (c: SlotChunk): boolean => !c.closed && c.state !== "executed" && c.maxTime > now;
  const rows: SlotRow[] = chunks.map((c) => {
    const slot = Number(c.sequence - accountSequence);
    const rivals = chunks.filter((o) => o !== c && o.sequence === c.sequence && live(o)).map(ref);
    let status: SlotStatus;
    let message: string;
    if (c.state === "executed") {
      status = "executed";
      message = "Has run.";
    } else if (c.state === "consumed" || c.state === "failed") {
      status = "taken";
      message =
        c.state === "failed"
          ? "It was sent and failed: the network used its sequence number all the same, so it can never run again."
          : "Another transaction used this sequence number. It can never run.";
    } else if (c.closed) {
      status = "closed";
      message = "Its proposal is closed; its slot is not used by it any more.";
    } else if (c.maxTime <= now) {
      status = "expired";
      message = "Its time bound has passed; it can no longer run.";
    } else if (slot <= 0) {
      status = "taken";
      message = `The account is already at sequence number ${accountSequence}, so this number was used by another transaction. It can never run.`;
    } else if (rivals.length > 0) {
      status = "competes";
      message = `Shares slot ${slot} with ${rivals.join(", ")}: only one of them can ever run, and whichever runs first makes the others unusable.`;
    } else if (slot === 1) {
      status = "next";
      message = "Can run as soon as it has enough signatures.";
    } else {
      status = "waits";
      message = `Waits for slot${slot === 2 ? "" : "s"} 1${slot === 2 ? "" : ` to ${slot - 1}`} to be used first.`;
    }
    return { ...c, slot, status, rivals, message };
  });
  // A waiting chunk is stuck when a slot before it has nothing live on it.
  return rows.map((r) => {
    if (r.status !== "waits" && r.status !== "next") return r;
    const missing: number[] = [];
    for (let s = 1; s < r.slot; s++) {
      const held = rows.some((o) => o.slot === s && o.status !== "taken" && live(o));
      if (!held) missing.push(s);
    }
    if (missing.length === 0) return r;
    return {
      ...r,
      message: `Waits for slot${missing.length === 1 ? "" : "s"} ${missing.join(", ")}, which no open proposal is prepared for. Until something uses ${missing.length === 1 ? "that number" : "those numbers"} it cannot run.`,
    };
  });
}

/** One exact command for a way out, and what it does. */
export interface SlotAction {
  readonly command: string;
  readonly why: string;
}

export interface SlotAdvice {
  readonly stuck: readonly SlotRow[];
  /** The two ways out for the abandoned slots; empty when nothing is stuck. */
  readonly options: readonly string[];
  /** The exact commands, with full proposal ids, for the chunks listed. */
  readonly actions: readonly SlotAction[];
}

/** Chunks that can never run, or can only run after a slot nothing is prepared for, with the two ways out. */
export function slotAdvice(rows: readonly SlotRow[]): SlotAdvice {
  const stuck = rows.filter(
    (r) =>
      r.status !== "executed" &&
      r.status !== "closed" &&
      r.status !== "next" &&
      r.status !== "competes" &&
      (r.status !== "waits" || /no open proposal is prepared/.test(r.message)),
  );
  if (stuck.length === 0) return { stuck, options: [], actions: [] };
  const actions: SlotAction[] = [];
  const add = (a: SlotAction): void => {
    if (!actions.some((x) => x.command === a.command)) actions.push(a);
  };
  for (const r of stuck) {
    const missing = /Waits for slots? ([\d, ]+), which no open proposal is prepared for/.exec(
      r.message,
    );
    if (missing) {
      for (const n of (missing[1] as string).split(",").map((x) => Number(x.trim()))) {
        // A cancelled or lapsed proposal that still holds the number can be revoked: its signed copies stop working.
        const holder = rows.find(
          (o) => o.slot === n && (o.status === "closed" || o.status === "expired"),
        );
        if (holder) {
          add({
            command: `carried revoke ${holder.proposal} --key NAME`,
            why: `consumes sequence number ${holder.sequence} (slot ${n}, ${ref(holder)}, ${holder.status}), which ${ref(r)} waits on`,
          });
        } else {
          add({
            command: `carried cancel ${r.proposal} --key NAME`,
            why: `${ref(r)} waits on slot ${n}, which no proposal known to the pool holds; cancel it, then draft it again with carried rerun ${r.proposal} --key NAME`,
          });
        }
      }
    } else if (r.status === "expired") {
      add({
        command: `carried revoke ${r.proposal} --key NAME`,
        why: `consumes sequence number ${r.sequence} of ${ref(r)}, whose time bound has passed`,
      });
    }
  }
  return {
    stuck,
    actions,
    options: [
      "Consume the abandoned sequence number: propose a revocation (carried revoke) whose only operation uses that number. It needs the account's low threshold, and it frees every proposal waiting behind it.",
      "Or rebuild the waiting proposals: cancel them and propose them again, so they take the numbers that are free now. Nothing is lost but the signatures already collected.",
    ],
  };
}

export interface SlotWarning {
  readonly occupied: readonly { readonly sequence: bigint; readonly by: string }[];
  readonly message: string;
}

/**
 * Before a new proposal takes the next `count` slots, name the open chunks that already hold them.
 * Taking an occupied slot is legal and sometimes wanted (a replacement), but only one can run.
 */
export function slotCollision(
  open: readonly SlotChunk[],
  accountSequence: bigint,
  count: number,
  now: number,
): SlotWarning | undefined {
  const occupied: { sequence: bigint; by: string }[] = [];
  for (let k = 1; k <= count; k++) {
    const sequence = accountSequence + BigInt(k);
    for (const c of open) {
      if (c.sequence === sequence && !c.closed && c.state !== "executed" && c.maxTime > now) {
        occupied.push({ sequence, by: ref(c) });
      }
    }
  }
  if (occupied.length === 0) return undefined;
  return {
    occupied,
    message: `This payout would use sequence number${occupied.length === 1 ? "" : "s"} ${occupied.map((o) => o.sequence).join(", ")}, already prepared by ${[...new Set(occupied.map((o) => o.by))].join(", ")}. A transaction can only run on its own number, so only one of the two can ever run: whichever goes first makes the other unusable for good. To run both, build this one after the open ones (--after-open); it will then wait for them.`,
  };
}

/** The highest sequence number any live open chunk holds, or the account's own when none does. */
export function highestOpen(
  open: readonly SlotChunk[],
  accountSequence: bigint,
  now: number,
): bigint {
  let best = accountSequence;
  for (const c of open) {
    if (!c.closed && c.state !== "executed" && c.maxTime > now && c.sequence > best)
      best = c.sequence;
  }
  return best;
}
