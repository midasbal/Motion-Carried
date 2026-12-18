import {
  type DecodedClassic,
  type DecodedProposal,
  isClassicChunk,
  isSmartChunk,
  type Proposal,
  type ProposalView,
} from "@motion-carried/core";
import type { IndependentReport } from "./independent.js";

const rule = "-".repeat(72);

function decodeText(d: DecodedProposal | DecodedClassic, indent: string): string[] {
  const out: string[] = [];
  for (const w of [...d.warnings].sort((a) => (a.severity === "critical" ? -1 : 1))) {
    out.push(`${indent}${w.severity === "critical" ? "CRITICAL" : "warning"}: ${w.message}`);
  }
  for (const l of d.lines) out.push(`${indent}${"  ".repeat(l.depth ?? 0)}${l.text}`);
  return out;
}

/** Full values behind abbreviated lines, so nothing a signer approves is only shown shortened. */
function fullValues(d: DecodedProposal | DecodedClassic, indent: string): string[] {
  const out: string[] = [];
  for (const l of d.lines) {
    for (const v of l.values ?? [])
      out.push(`${indent}${v.role}${v.label ? ` (${v.label})` : ""}: ${v.full}`);
  }
  return out;
}

export interface RenderOptions {
  /** Print the full address, key and hash behind every abbreviation. */
  readonly full?: boolean;
  readonly independent?: IndependentReport;
}

export function renderView(view: ProposalView, opts: RenderOptions = {}): string {
  const l: string[] = [];
  l.push(rule);
  l.push(`Proposal ${view.id}`);
  l.push(`  short id   ${view.shortId}`);
  l.push(`  status     ${view.status}${view.label ? `   label: ${view.label}` : ""}`);
  l.push(
    `  network    ${view.network}   kind ${view.kind}   chunks ${view.chunks.length} (${view.executed} executed)`,
  );
  l.push(`  treasury   ${view.treasury}`);
  l.push(`  created by ${view.creator}`);
  for (const c of view.chunks) {
    l.push("");
    l.push(
      `Chunk ${c.index + 1} of ${view.chunks.length}   state ${c.state}${c.txHash ? `   tx ${c.txHash}` : ""}`,
    );
    l.push(...decodeText(c.decode, "  "));
    if ("rules" in c.decode) {
      for (const r of c.decode.rules) l.push(`  ${r.text}`);
      for (const h of c.decode.headroom) l.push(`  ${h.text}`);
      l.push(`  ${c.decode.expiry.text}`);
    } else {
      l.push(`  ${c.decode.requirement.text}`);
      l.push(`  ${c.decode.expiry.text}`);
      l.push(`  Sequence: ${c.decode.sequence.text}   Memo: ${c.decode.memo.text}`);
    }
    if (opts.full) l.push(...fullValues(c.decode, "    "));
    l.push(`  Fingerprint to compare on another device: ${c.decode.fingerprint}`);
    for (const w of c.decode.walletChecks) {
      l.push(`  ${w.title}: ${w.shows}`);
      for (const f of w.fields) l.push(`      ${f.name} ${f.value}`);
    }
  }
  if (view.signers.length > 0) {
    l.push("");
    l.push(`Approvals (${view.signers.length}):`);
    for (const s of view.signers)
      l.push(
        `  ${s.signer}  ${s.chunks} chunk(s)${s.counts ? `, counts: ${s.counts}` : ""}${s.revived ? " (revived)" : ""}`,
      );
  }
  if (view.revalidation) {
    l.push(
      `Checked against the chain now: ${view.revalidation.ready ? "ready to execute" : "not ready"}.`,
    );
  }
  if (opts.independent) l.push("", ...renderIndependent(opts.independent));
  l.push(rule);
  return `${l.join("\n")}\n`;
}

export function renderIndependent(r: IndependentReport): string[] {
  if (!r.available) {
    return [
      "Independent check (second implementation in Rust): NOT RUN. Build it once with `npm run digest:build` (needs the Rust toolchain).",
    ];
  }
  const l = [
    `Independent check (second implementation in Rust, official XDR types): ${r.failed === 0 ? "every value recomputed and equal" : `${r.failed} MISMATCH`}`,
  ];
  for (const c of r.checks)
    l.push(`  chunk ${c.chunk + 1} ${c.what}: ${c.ok ? "OK" : "MISMATCH"} ${c.detail}`);
  l.push(
    "  Independent: the hash preimage structures, the encoding and the network id. Not independent: the transfer wording above (read by the TypeScript decode only) and the inputs it was given.",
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
