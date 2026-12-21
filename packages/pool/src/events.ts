import {
  approvalsNeeded,
  approverName,
  type EventType,
  type PoolEvent,
  type Proposal,
  purposeOf,
  type ReadAccessAction,
  type ReadTokenKind,
  revalidateProposal,
  sha256,
  short,
  type TreasuryState,
  toHex,
  utf8,
} from "@motion-carried/core";

/** An event before the store gives it a sequence number. */
export type NewEvent = Omit<PoolEvent, "seq">;

/** What the writer knows about the moment of the change and the store cannot work out alone. */
export interface EventInfo {
  /** How many approvals the most demanding rule needs; null or absent when unknown. */
  readonly need?: number | null;
  readonly ledger?: number;
}

const distinctSigners = (p: Proposal): string[] => [...new Set(p.approvals.map((a) => a.signer))];

const eventId = (proposal: string, type: EventType, key: string): string =>
  toHex(sha256(utf8(`${proposal}|${type}|${key}`))).slice(0, 32);

/**
 * The events a change from `prev` (absent for a new proposal) to `next` produced. Pure, and the
 * only place events are decided: every store calls it inside the transaction that saves the
 * proposal, so no writer (a route, the sweep, a refresh on read, an import) can change a proposal
 * without its events. Ids are derived from what happened, so the same transition written twice is
 * one event.
 */
export function deriveEvents(
  prev: Proposal | undefined,
  next: Proposal,
  at: number,
  info: EventInfo = {},
): NewEvent[] {
  const out: NewEvent[] = [];
  const base = {
    network: next.network,
    treasury: next.treasury,
    proposal: next.id,
    purpose: purposeOf(next),
    at,
  };
  const short = next.id.slice(0, 8);
  const done = (p: Proposal): number => p.chunks.filter((c) => c.state === "executed").length;
  const chunks = { done: done(next), total: next.chunks.length };
  const need = info.need ?? null;
  const push = (
    type: EventType,
    key: string,
    extra: Partial<Omit<NewEvent, "id" | "type" | "short" | keyof typeof base>> = {},
  ): void => {
    out.push({
      id: eventId(next.id, type, key),
      type,
      short,
      ...base,
      ...(info.ledger === undefined ? {} : { ledger: info.ledger }),
      chunks,
      ...extra,
    });
  };

  if (!prev) {
    push("proposal.created", "created", {
      approvals: { have: distinctSigners(next).length, need },
    });
    return out;
  }

  // New approvers, in the order they approved. The history length is part of the key: a signer who
  // withdrew and approved again in the same second is a different event, because the withdrawal
  // is in the history between the two.
  const known = new Set(distinctSigners(prev));
  let have = known.size;
  const seen = new Set(known);
  for (const a of [...next.approvals].sort((x, y) => x.createdAt - y.createdAt)) {
    if (seen.has(a.signer)) continue;
    seen.add(a.signer);
    have += 1;
    push("approval.added", `${a.signer}|${a.createdAt}|h${prev.history.length}`, {
      approvals: { have, need },
    });
  }

  const finished = prev.status !== "executed" && next.status === "executed";
  const lastChunk = next.chunks.length - 1;
  for (const c of next.chunks) {
    const before = prev.chunks.find((x) => x.index === c.index)?.state;
    if (before === c.state) continue;
    if (c.state === "executed") {
      // The chunk that finishes the proposal is reported once, as the proposal.
      if (finished && c.index === lastChunk) continue;
      push("chunk.executed", `chunk${c.index}`, {
        ...(c.txHash ? { tx: c.txHash } : {}),
        ...(c.ledger === undefined ? {} : { ledger: c.ledger }),
      });
    } else if (c.state === "consumed") {
      push("chunk.consumed", `chunk${c.index}`);
    }
  }

  next.history.forEach((h, i) => {
    if (i < prev.history.length) return;
    const key = `h${i}`;
    const approvals = { have: distinctSigners(next).length, need };
    // A withdrawal keeps the status, so it is told apart by its event name, not by where it went.
    if (h.event === "withdraw") {
      push("approval.withdrawn", key, { approvals });
      return;
    }
    switch (h.to) {
      case "ready":
        push("proposal.ready", key, { approvals });
        break;
      case "executed": {
        const last = [...next.chunks].reverse().find((c) => c.txHash);
        push("proposal.executed", key, {
          ...(last?.txHash ? { tx: last.txHash } : {}),
          ...(last?.ledger === undefined ? {} : { ledger: last.ledger }),
        });
        break;
      }
      case "partially-executed":
        push("proposal.stopped", key, { reason: h.code ?? "stopped" });
        break;
      case "expired":
        push("proposal.expired", key);
        break;
      case "invalidated":
        if (h.event === "cancel") push("proposal.cancelled", key);
        else push("proposal.invalidated", key, { reason: h.code ?? "cannot-run" });
        break;
      default:
        break;
    }
  });
  return out;
}

/**
 * A signer id shortened for a notification, by the approver naming of the proposal screen: an
 * address abbreviated, a passkey by its fingerprint, any other signer as its kind and the end of
 * its key.
 */
export function signerShort(signer: string): string {
  const name = approverName(signer);
  if (/^[GC][A-Z2-7]{55}$/.test(name)) return short(name);
  if (name !== signer) return name;
  const kind = signer.split(":")[0] ?? "signer";
  return `${kind} ...${signer.slice(-8)}`;
}

/**
 * The event for a change to a treasury's webhooks: what was done, by whom and how many are active
 * now. Never the URL, so the feed and every other hook can show it. `key` tells two changes apart.
 */
export function webhookEvent(change: {
  readonly network: NewEvent["network"];
  readonly treasury: string;
  readonly action: "registered" | "removed";
  readonly by: string;
  readonly active: number;
  readonly total: number;
  readonly at: number;
  readonly key: string;
}): NewEvent {
  return {
    id: eventId(change.treasury, "webhook.changed", `${change.action}|${change.key}|${change.at}`),
    type: "webhook.changed",
    network: change.network,
    treasury: change.treasury,
    proposal: "",
    short: "",
    at: change.at,
    webhook: {
      action: change.action,
      by: signerShort(change.by),
      active: change.active,
      total: change.total,
    },
  };
}

/**
 * The event for a change to who may read a treasury: private reads turned on or off, a token
 * issued or revoked, by which signer, and how many tokens are active after it. A token is named by
 * its public id and kind, never by its value. `key` tells two changes apart.
 */
export function accessEvent(change: {
  readonly network: NewEvent["network"];
  readonly treasury: string;
  readonly action: ReadAccessAction;
  readonly by: string;
  readonly active: number;
  readonly token?: { readonly id: string; readonly kind: ReadTokenKind };
  readonly at: number;
  readonly key: string;
}): NewEvent {
  return {
    id: eventId(change.treasury, "access.changed", `${change.action}|${change.key}|${change.at}`),
    type: "access.changed",
    network: change.network,
    treasury: change.treasury,
    proposal: "",
    short: "",
    at: change.at,
    access: {
      action: change.action,
      by: signerShort(change.by),
      active: change.active,
      ...(change.token ? { token: change.token } : {}),
    },
  };
}

/** What an event needs to know about the moment: the ledger and how many approvals are required. */
export function infoFor(p: Proposal, state: TreasuryState): EventInfo {
  let need: number | null = null;
  try {
    need = approvalsNeeded(revalidateProposal(p, state));
  } catch {
    need = null;
  }
  return { need, ...("ledger" in state ? { ledger: state.ledger } : {}) };
}
