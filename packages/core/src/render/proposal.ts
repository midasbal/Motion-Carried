import { type AddressNames, approverName } from "../accounts/approver.js";
import type { DecodedProposal } from "../accounts/decode.js";
import type { DecodedLine } from "../accounts/decode-support.js";
import { type SignerNames, storedSignerLabel, withStoredCheck } from "../accounts/signer-label.js";
import type { DecodedClassic } from "../classic/decode.js";
import { isClassicChunk, isSmartChunk, type Proposal } from "../proposals/model.js";
import type { ProposalView } from "../proposals/view.js";
import { plain } from "../text.js";

const rule = "-".repeat(72);

type Decode = DecodedProposal | DecodedClassic;

/**
 * Every string below that did not come from this program (a label, a memo, a data entry, a rule
 * name, a chain or pool text) goes through plain() on its way to the screen: one field, one line,
 * no control sequence, no direction override.
 */
const t = (s: string | undefined | null): string => plain(s ?? "");

function decodeText(d: Decode, indent: string, full: boolean): string[] {
  const out: string[] = [];
  for (const w of [...d.warnings].sort((a) => (a.severity === "critical" ? -1 : 1))) {
    out.push(`${indent}${w.severity === "critical" ? "CRITICAL" : "warning"}: ${t(w.message)}`);
  }
  for (const l of d.lines) {
    const pad = `${indent}${"  ".repeat(l.depth ?? 0)}`;
    out.push(`${pad}${t(l.text)}`);
    if (full) out.push(...fullValues(l, `${pad}    `));
  }
  return out;
}

/**
 * The values behind a line, in full and never shortened: on a screen a person confirms on, every
 * payee, token, contract and signer address is printed whole, under the line that names it. A
 * value the line already shows whole is not repeated.
 */
function fullValues(line: DecodedLine, indent: string): string[] {
  const out: string[] = [];
  for (const v of line.values ?? []) {
    if (line.text.includes(v.full)) continue;
    const base = v.base && v.base !== v.full ? `   (funds go to ${t(v.base)})` : "";
    out.push(`${indent}${v.role}${v.label ? ` (${t(v.label)})` : ""}: ${t(v.full)}${base}`);
  }
  return out;
}

/** One value the second implementation recomputed, and whether it equals the TypeScript one. */
export interface IndependentCheck {
  readonly chunk: number;
  readonly what: string;
  readonly ok: boolean;
  /**
   * True when the checker ran and did not read this part: not a disagreement (`ok` is false, and
   * the report does not count it as failed), and never an agreement either.
   */
  readonly unread?: boolean;
  /** One line a person can read. */
  readonly detail: string;
}

/** What the independent Rust check found: the native program on the command line, the same program compiled to WebAssembly in the browser. */
export interface IndependentReport {
  /** The checker ran and its answers were read. False when there is none, or it is stale. */
  readonly available: boolean;
  readonly checks: readonly IndependentCheck[];
  /** How many comparisons disagreed. A part the checker did not read is counted in `unread`, not here. */
  readonly failed: number;
  /** How many parts the checker ran on and did not read; absent when none. */
  readonly unread?: number;
  /** Why it did not run, when it did not: no binary, an out-of-date binary, WebAssembly not available. */
  readonly reason?: string;
}

export interface RenderOptions {
  /**
   * Print the full address, key and hash behind every line, under it. The screens a person signs
   * or confirms on (propose, approve, sign, execute, adopt, revoke, webhook) always set this; it
   * is off only where nothing is being confirmed, such as a listing.
   */
  readonly full?: boolean;
  readonly independent?: IndependentReport;
  /** Names of keys this machine knows, shown beside an approver's address. */
  readonly names?: AddressNames;
  /** The names this screen knows signers by (a browser's remembered passkeys): the creator and the approvers are written as every other screen writes a signer. */
  readonly signerNames?: SignerNames;
}

/**
 * Why a proposal is held, one sentence each, as `carried execute` says it: a rule whose end has
 * passed, a spending limit that is used up, a time not yet reached. Empty when nothing holds it.
 */
export function heldReasons(view: Pick<ProposalView, "holds">): string[] {
  return (view.holds ?? []).map((h) => {
    const text = t(h.message);
    return text.startsWith("Held:") ? text : `Held: ${text}`;
  });
}

export function renderView(view: ProposalView, opts: RenderOptions = {}): string {
  const l: string[] = [];
  const full = opts.full === true;
  const who = (id: string): string =>
    withStoredCheck(
      id,
      opts.signerNames ? storedSignerLabel(id, opts.signerNames) : approverName(id, opts.names),
    );
  l.push(rule);
  l.push(`Proposal ${view.id}`);
  l.push(`  short id   ${view.shortId}`);
  l.push(`  status     ${view.status}${view.label ? `   label: ${t(view.label)}` : ""}`);
  l.push(
    `  network    ${t(view.network)}   kind ${view.kind}   chunks ${view.chunks.length} (${view.executed} executed)`,
  );
  l.push(`  treasury   ${t(view.treasury)}`);
  l.push(`  created by ${t(who(view.creator))}`);
  for (const c of view.chunks) {
    l.push("");
    l.push(
      `Chunk ${c.index + 1} of ${view.chunks.length}   state ${c.state}${c.txHash ? `   tx ${t(c.txHash)}` : ""}`,
    );
    l.push(...decodeText(c.decode, "  ", full));
    if (c.state === "executed") {
      // It has run: its expiry, the room under its limit and what a wallet would show are past.
      if (!("rules" in c.decode)) {
        l.push(`  Sequence: ${t(c.decode.sequence.text)}   Memo: ${t(c.decode.memo.text)}`);
        l.push(`  ${t(c.decode.fee.text)}`);
      }
      l.push(
        `  Executed${c.txHash ? ` in transaction ${t(c.txHash)}` : ""}${c.ledger === undefined ? "" : ` (ledger ${c.ledger})`}. There is nothing left to sign or send for it.`,
      );
      continue;
    }
    if ("rules" in c.decode) {
      if (c.decode.actAlone !== undefined) l.push(`  ${t(c.decode.actAlone)}`);
      for (const r of c.decode.rules) l.push(`  ${t(r.text)}`);
      for (const h of c.decode.headroom) l.push(`  ${t(h.text)}`);
      l.push(`  ${t(c.decode.expiry.text)}`);
    } else {
      l.push(`  ${t(c.decode.requirement.text)}`);
      l.push(`  ${t(c.decode.expiry.text)}`);
      l.push(`  Sequence: ${t(c.decode.sequence.text)}   Memo: ${t(c.decode.memo.text)}`);
      l.push(`  ${t(c.decode.fee.text)}`);
    }
    l.push(`  Fingerprint to compare on another device: ${t(c.decode.fingerprint)}`);
    for (const w of c.decode.walletChecks) {
      l.push(`  ${t(w.title)}: ${t(w.shows)}`);
      for (const f of w.fields) l.push(`      ${t(f.name)} ${t(f.value)}`);
    }
  }
  if (view.signers.length > 0) {
    l.push("");
    l.push(`Approvals (${view.signers.length}):`);
    for (const s of view.signers)
      l.push(
        `  ${t(who(s.signer))}  ${s.chunks} chunk(s)${s.counts ? `, counts: ${t(s.counts)}` : ""}${s.ran ? `, ${t(s.ran)}` : ""}${s.revived ? " (revived)" : ""}`,
      );
  }
  if (view.revalidation) {
    l.push(
      `Checked against the chain now: ${view.revalidation.ready ? "ready to execute" : "not ready"}.`,
    );
    for (const reason of heldReasons(view)) l.push(reason);
    if (view.laterChunksNote) l.push(t(view.laterChunksNote));
  }
  if (opts.independent) l.push("", ...renderIndependent(opts.independent));
  l.push(rule);
  return `${l.join("\n")}\n`;
}

export function renderIndependent(r: IndependentReport): string[] {
  if (!r.available) {
    return [
      `Independent check (second implementation in Rust): NOT RUN${r.reason ? `, ${r.reason}` : ""}. Build it once with \`npm run digest:build\` (needs the Rust toolchain).`,
    ];
  }
  const l = [
    `Independent check (second implementation in Rust, official XDR types): ${r.failed > 0 ? `${r.failed} MISMATCH` : (r.unread ?? 0) > 0 ? `${r.unread} part${r.unread === 1 ? "" : "s"} NOT READ` : "every value recomputed and equal"}`,
  ];
  for (const c of r.checks)
    l.push(
      `  chunk ${c.chunk + 1} ${c.what}: ${c.ok ? "OK" : c.unread ? "NOT READ" : "MISMATCH"} ${c.detail}`,
    );
  l.push(
    "  Independent: the hash preimage structures, the encoding, the network id, for a smart entry the account, expiry and context count read from the signed entry, the token, payee and amount of every transfer and payment, and every change to the treasury's own signers, rules, thresholds, limits and standing orders that it knows the shape of. Not independent: the sentences above, how an amount reads in a token's decimals, a call or operation it does not know (reported as not read), the rule ids, and the entry itself, which it was given.",
  );
  return l;
}

/** What a proposal is made of, for the line that says what was recomputed. */
export function recomputedSummary(p: Proposal): string {
  const smart = p.chunks.filter((c) => isSmartChunk(c.signable)).length;
  const classic = p.chunks.filter((c) => isClassicChunk(c.signable)).length;
  const parts = [
    `the proposal id`,
    `${p.chunks.length} chunk digest${p.chunks.length === 1 ? "" : "s"}`,
  ];
  if (smart > 0) parts.push(`${smart} authorization payload${smart === 1 ? "" : "s"}`);
  if (classic > 0) parts.push(`${classic} transaction hash${classic === 1 ? "" : "es"}`);
  parts.push(`${p.approvals.length} approval signature${p.approvals.length === 1 ? "" : "s"}`);
  return parts.join(", ");
}
