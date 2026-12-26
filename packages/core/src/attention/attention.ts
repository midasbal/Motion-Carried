import { addressesBehind } from "../accounts/one-person.js";
import { passkeyFingerprint } from "../accounts/passkey-signer.js";
import { passkeyLabel } from "../accounts/signer-label.js";
import { type SignerRef, signerId } from "../accounts/signers.js";
import type { AuthorityMap } from "../authority/types.js";
import { dateText, durationText } from "../orders/describe.js";
import { statusOf } from "../orders/read.js";
import type { Proposal } from "../proposals/model.js";
import {
  type RevalidationFinding,
  type RevalidationState,
  revalidateProposal,
  type SmartState,
} from "../proposals/revalidate.js";
import { nextChunkStanding } from "../proposals/standing.js";
import type { ClassicHealth, ContractHealth } from "../rent/health.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { plain } from "../text.js";

/**
 * What needs a signer's attention on one treasury, from the same three reads the other screens use:
 * the open proposals (judged by the revalidation the proposal screen shows), rent health and the
 * authority map. Pure: nothing is read here. A read that failed is listed as not checked and is
 * never taken to mean there is nothing to do.
 */

export type AttentionKind =
  | "approve"
  | "run"
  | "held-by-limit"
  | "blocked"
  | "expiring"
  | "rent"
  | "rule-ending"
  | "single-key"
  /** A standing order's payment is due, or overdue, or about to be. */
  | "order-due"
  | "order-overdue"
  /** The stored entry of a standing order is archived or close to it. */
  | "order-entry";

/** "now": something waits or is broken. "soon": it will. "risk": how the treasury is set up. */
export type AttentionUrgency = "now" | "soon" | "risk";

export interface AttentionItem {
  readonly kind: AttentionKind;
  readonly urgency: AttentionUrgency;
  readonly text: string;
  readonly proposalId?: string;
  /** Set when the signer asked about has not approved this proposal yet and can. */
  readonly yours?: boolean;
}

export interface Attention {
  readonly treasury: string;
  readonly items: readonly AttentionItem[];
  /** Checks that could not be made, each with why. */
  readonly notChecked: readonly string[];
  /** Plain sentences about what the answer does not cover. */
  readonly notes: readonly string[];
}

/** A proposal that expires within this long is said to expire soon; a smart one lives a day by default. */
export const ENDING_SOON_SECONDS = 6 * 60 * 60;
const LEDGER_SECONDS = 5;

export interface AttentionInput {
  readonly treasury: string;
  /** Absent when the pool could not be read; `notChecked` then says why. */
  readonly proposals?: { readonly proposals: readonly Proposal[]; readonly cut: boolean };
  readonly state?: RevalidationState;
  readonly health?: ContractHealth | ClassicHealth;
  readonly authority?: AuthorityMap;
  /** The network's clock (ledger close time, seconds): without it no order is judged due or overdue. */
  readonly closeTime?: number;
  /** The G address of the signer asking, to mark what waits on them. */
  readonly me?: string;
  /** How a signer is written; the default is the address, or the kind and the start of its key. */
  readonly labelOf?: (signer: SignerRef) => string;
  readonly notChecked: readonly string[];
}

const isSmartState = (s: RevalidationState): s is SmartState => "ledger" in s;

/** A signer in one short name: the address, or the passkey's check as the registration page shows it. */
export function shortSignerName(s: SignerRef): string {
  if (s.kind === "delegated") return s.address;
  if (s.verifier === TESTNET_CONTRACTS.webauthnVerifier) {
    return passkeyLabel(passkeyFingerprint(s.keyData));
  }
  return addressesBehind(s)[0] ?? `${signerId(s).slice(0, 24)}...`;
}

interface Waiting {
  readonly names: string[];
  readonly yours: boolean;
}

/** Who has not approved the next chunk yet, of the signers whose approval would count for it. */
function waitingOn(
  p: Proposal,
  chunk: number,
  ruleIds: readonly number[],
  state: RevalidationState,
  me: string | undefined,
  labelOf: (signer: SignerRef) => string,
): Waiting {
  const approved = new Set(p.approvals.filter((a) => a.chunk === chunk).map((a) => a.signer));
  if (!isSmartState(state)) {
    const missing = state.account.signers.filter((s) => s.weight > 0 && !approved.has(s.key));
    return {
      names: missing.map((s) => s.key),
      yours: me !== undefined && missing.some((s) => s.key === me),
    };
  }
  const signers = new Map<string, SignerRef>();
  for (const rule of state.rules) {
    if (!ruleIds.includes(rule.id)) continue;
    for (const s of rule.signers) signers.set(signerId(s), s);
  }
  const missing = [...signers].filter(([id]) => !approved.has(id)).map(([, s]) => s);
  return {
    names: missing.map(labelOf),
    yours: me !== undefined && missing.some((s) => addressesBehind(s).includes(me)),
  };
}

/** Seconds until a proposal ends, or undefined when that is not known. */
function endsIn(p: Proposal, state: RevalidationState): number | undefined {
  if (p.expiry.unit === "time") {
    return isSmartState(state) ? undefined : p.expiry.value - state.now;
  }
  return isSmartState(state) ? (p.expiry.value - state.ledger) * LEDGER_SECONDS : undefined;
}

const about = (seconds: number): string =>
  seconds >= 3600
    ? `about ${Math.round(seconds / 3600)} hours`
    : `about ${Math.max(1, Math.round(seconds / 60))} minutes`;

function proposalItems(input: AttentionInput, p: Proposal): AttentionItem[] {
  const short = p.id.slice(0, 12);
  const { state } = input;
  if (!state) return [];
  const rv = revalidateProposal(p, state);
  if (rv.expired || rv.invalid) return [];
  const open = p.chunks.find((c) => c.state !== "executed");
  if (!open) return [];
  const chunk = rv.chunks[open.index];
  const out: AttentionItem[] = [];
  const add = (item: Omit<AttentionItem, "proposalId">): void => {
    out.push({ ...item, proposalId: p.id });
  };
  const blocks: RevalidationFinding[] = [...(chunk?.findings ?? []), ...rv.findings].filter(
    (f) => f.severity === "block" && f.code !== "unknown-requirement",
  );
  const limit = blocks.filter((f) => f.code === "exceeds-spending-limit");
  for (const f of limit) {
    add({
      kind: "held-by-limit",
      urgency: "now",
      text: `${short} is held by a limit: ${f.message}`,
    });
  }
  for (const f of new Set(blocks.filter((f) => !limit.includes(f)).map((f) => f.message))) {
    add({ kind: "blocked", urgency: "now", text: `${short} cannot run: ${f}` });
  }
  const unmet = (chunk?.rules ?? []).filter((r) => !r.met);
  if (unmet.length > 0) {
    const labelOf = input.labelOf ?? shortSignerName;
    const ruleIds = unmet.map((r) => r.ruleId);
    const waiting = waitingOn(p, open.index, ruleIds, state, input.me, labelOf);
    const counts = unmet
      .map((r) => `${r.counted} of ${r.required ?? "?"} approvals for ${r.label}`)
      .join(", ");
    add({
      kind: "approve",
      urgency: "now",
      text: `${short} has ${counts}${waiting.names.length > 0 ? `; not approved yet: ${waiting.names.join(", ")}` : ""}`,
      ...(waiting.yours ? { yours: true } : {}),
    });
  } else if (nextChunkStanding(p, state, "carried execute").nextChunkReady) {
    add({
      kind: "run",
      urgency: "now",
      text: `${short} has its approvals and waits to be run: carried execute ${short}`,
    });
  }
  const left = endsIn(p, state);
  if (left !== undefined && left > 0 && left <= ENDING_SOON_SECONDS) {
    add({ kind: "expiring", urgency: "soon", text: `${short} expires in ${about(left)}` });
  }
  return out;
}

function healthItems(health: ContractHealth | ClassicHealth): {
  items: AttentionItem[];
  notChecked: string[];
} {
  const items: AttentionItem[] = [];
  const notChecked: string[] = [];
  const { kind, line } = health.verdict;
  if (kind === "archived" || kind === "missing") {
    items.push({ kind: "rent", urgency: "now", text: line });
  } else if (kind === "needs-extending") {
    items.push({ kind: "rent", urgency: "soon", text: line });
  } else if (kind === "incomplete") {
    notChecked.push(`rent: ${line}`);
  }
  if (health.kind === "contract") {
    for (const f of health.ruleExpiries) {
      if (f.severity === "info") continue;
      items.push({ kind: "rule-ending", urgency: "soon", text: f.message });
    }
  }
  return { items, notChecked };
}

function singleKeyItems(map: AuthorityMap): AttentionItem[] {
  const title = new Map(map.capabilities.map((c) => [c.id, c.title]));
  const named = (ids: readonly string[]): string => ids.map((id) => title.get(id) ?? id).join("; ");
  return [
    ...map.aloneKeys.map(
      (k): AttentionItem => ({
        kind: "single-key",
        urgency: "risk",
        text: `One key alone, ${k.label}, can: ${named(k.capabilities)}`,
      }),
    ),
    ...map.lossStops.map(
      (k): AttentionItem => ({
        kind: "single-key",
        urgency: "risk",
        text: `Losing one key, ${k.label}, stops: ${named(k.capabilities)}`,
      }),
    ),
  ];
}

/** An order that falls due within this long is said to be coming. */
const ORDER_COMING_SECONDS = 24 * 60 * 60;

/** What waits on the standing orders: payments due, overdue and coming, and an order whose stored entry is going. */
function orderItems(
  treasury: string,
  map: AuthorityMap,
  closeTime: number | undefined,
  health: ContractHealth | ClassicHealth | undefined,
): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const route of map.routes) {
    const o = route.order;
    if (!o || route.status !== "usable" || route.ruleId === undefined) continue;
    const name = `standing order "${route.title}" (rule ${route.ruleId})`;
    const send = `anyone may send it: carried order trigger ${treasury} --rule ${route.ruleId} --key NAME`;
    const next = BigInt(o.nextDue);
    if (closeTime !== undefined) {
      const status = statusOf(
        {
          token: o.token,
          payee: o.payee,
          amount: BigInt(o.amount),
          periodSeconds: BigInt(o.periodSeconds),
          payments: o.payments,
          paymentsLeft: o.paymentsLeft,
          nextDue: next,
        },
        closeTime,
      );
      if (status === "due" || status === "overdue") {
        const late = BigInt(closeTime) - next;
        out.push({
          kind: status === "overdue" ? "order-overdue" : "order-due",
          urgency: "now",
          text: `${status === "overdue" ? "OVERDUE: " : ""}${name} has a payment due: ${o.display} to ${o.payee}, due from ${dateText(next)}${late > 0n ? ` (${durationText(late)} ago)` : ""}; ${send}`,
        });
      } else if (status === "waiting" && next - BigInt(closeTime) <= BigInt(ORDER_COMING_SECONDS)) {
        out.push({
          kind: "order-due",
          urgency: "soon",
          text: `${name} falls due from ${dateText(next)}: ${o.display} to ${o.payee}`,
        });
      }
    }
    const entry = health?.kind === "contract" ? orderEntryOf(health, route.ruleId) : undefined;
    if (entry?.state === "archived" || entry?.state === "missing") {
      out.push({
        kind: "order-entry",
        urgency: "now",
        text: `The stored entry of the ${name} is ${entry.state === "archived" ? "archived" : "missing"}, so it cannot pay until that is put right: carried restore ${treasury} --key NAME`,
      });
    } else if (entry?.state === "expiring") {
      out.push({
        kind: "order-entry",
        urgency: "soon",
        text: `The stored entry of the ${name} runs out in ${entry.daysLeft === undefined ? "under 30 days" : `${entry.daysLeft.toFixed(1)} days`}: carried extend ${treasury} --key NAME`,
      });
    }
  }
  return out;
}

const orderEntryOf = (
  health: ContractHealth,
  ruleId: number,
): ContractHealth["entries"][number] | undefined =>
  health.entries.find((e) => e.label.startsWith(`standing order of rule ${ruleId} `));

const ORDER: Record<AttentionUrgency, number> = { now: 0, soon: 1, risk: 2 };

export function attentionOf(input: AttentionInput): Attention {
  const items: AttentionItem[] = [];
  const notChecked = [...input.notChecked];
  const notes: string[] = [];
  if (input.proposals) {
    const { proposals, cut } = input.proposals;
    if (proposals.length === 0) {
      notes.push(
        "The pool lists no open proposal. A private treasury lists nothing to a reader without its read token.",
      );
    } else if (!input.state) {
      notChecked.push(
        "open proposals: the treasury could not be read from the chain, so none of them was judged",
      );
    }
    if (cut) notChecked.push("open proposals: there are more than are read; the first ones were");
    for (const p of proposals) items.push(...proposalItems(input, p));
  }
  if (input.health) {
    const h = healthItems(input.health);
    items.push(...h.items);
    notChecked.push(...h.notChecked);
  }
  if (input.authority) {
    items.push(...singleKeyItems(input.authority));
    items.push(...orderItems(input.treasury, input.authority, input.closeTime, input.health));
    if (input.closeTime === undefined && input.authority.routes.some((r) => r.order)) {
      notChecked.push(
        "standing orders: the network's clock was not read, so no order was judged due or overdue",
      );
    }
    if (input.authority.routes.some((r) => r.status === "unknown")) {
      notChecked.push(
        "single points of failure: a rule has a policy this product cannot read, so it was not counted",
      );
    }
  }
  return {
    treasury: input.treasury,
    items: items
      .map((i) => ({ ...i, text: plain(i.text) }))
      .sort(
        (a, b) =>
          Number(b.yours === true) - Number(a.yours === true) ||
          ORDER[a.urgency] - ORDER[b.urgency],
      ),
    notChecked: notChecked.map((t) => plain(t)),
    notes,
  };
}

/** Whether anything waits or will soon, or a check could not be made: what an unattended run reports. */
export const needsAttention = (a: Attention): boolean =>
  a.notChecked.length > 0 || a.items.some((i) => i.urgency !== "risk");

const HEADINGS: Record<AttentionUrgency, string> = {
  now: "Waiting now",
  soon: "Coming soon",
  risk: "Single points of failure",
};

export function renderAttention(a: Attention): string {
  const lines = [`Attention for ${a.treasury}`];
  for (const urgency of ["now", "soon", "risk"] as const) {
    const mine = a.items.filter((i) => i.urgency === urgency);
    if (mine.length === 0) continue;
    lines.push("", `${HEADINGS[urgency]}:`);
    for (const i of mine) lines.push(`  ${i.yours ? "YOURS: " : ""}${i.text}`);
  }
  if (a.notChecked.length > 0) {
    lines.push("", "NOT CHECKED (this is not the same as nothing to do):");
    for (const t of a.notChecked) lines.push(`  ${t}`);
  }
  if (a.items.length === 0 && a.notChecked.length === 0) {
    lines.push("", "Nothing needs attention in what was checked.");
  }
  for (const n of a.notes) lines.push("", n);
  return lines.join("\n");
}
