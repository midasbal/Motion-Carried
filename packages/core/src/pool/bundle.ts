import { canonicalJson } from "../proposals/canonical.js";
import type { ApprovalSession, Proposal } from "../proposals/model.js";
import type { PoolClient } from "./client.js";
import { verifyPoolProposal } from "./verify.js";
import {
  draftOf,
  POOL_LIMITS,
  type PoolProposal,
  PoolTampered,
  type ProposerProof,
} from "./wire.js";

export const BUNDLE_FORMAT = "motion-carried-proposal";

/** One proposal with its approvals in a single file: the fallback for a pool outage or censorship. */
export interface ProposalBundle {
  readonly format: typeof BUNDLE_FORMAT;
  readonly version: 1;
  readonly exportedAt: number;
  readonly proposal: Proposal;
  readonly proof: ProposerProof;
}

/** Canonical text of a bundle for a verified proposal. */
export function exportBundle(view: PoolProposal, now: number): string {
  const bundle: ProposalBundle = {
    format: BUNDLE_FORMAT,
    version: 1,
    exportedAt: now,
    proposal: view.proposal,
    proof: view.proof,
  };
  return canonicalJson(bundle);
}

/** Parse a bundle and verify all of it (id, signables, every approval, the proof). */
export async function parseBundle(text: string): Promise<PoolProposal> {
  if (text.length > POOL_LIMITS.bodyBytes * 2) {
    throw new PoolTampered("This file is larger than any proposal the pool accepts");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PoolTampered("This file is not a proposal file (it is not JSON)");
  }
  const b = raw as Partial<ProposalBundle> | null;
  if (!b || b.format !== BUNDLE_FORMAT || b.version !== 1 || !Number.isSafeInteger(b.exportedAt)) {
    throw new PoolTampered("This file is not a Motion Carried proposal file");
  }
  return verifyPoolProposal({
    proposal: b.proposal,
    proof: b.proof,
    version: 1,
    serverTime: b.exportedAt,
  });
}

export interface ImportResult {
  readonly view: PoolProposal;
  /** Approvals the target pool refused (for example from a signer who has since left). */
  readonly skipped: readonly { readonly signer: string; readonly reason: string }[];
}

/**
 * Replay a bundle into a pool through its normal API, so the target validates everything again:
 * create with the proof, then each other signer's session in the order they were made.
 */
export async function importBundle(client: PoolClient, text: string): Promise<ImportResult> {
  const parsed = await parseBundle(text);
  const p = parsed.proposal;
  if (p.chunks.some((c) => c.state !== "pending") || !["collecting", "ready"].includes(p.status)) {
    throw new PoolTampered(
      "This proposal has already started to execute. What it paid is on the chain; only a proposal that has paid nothing can be imported.",
    );
  }
  const sessions = new Map<string, ApprovalSession & { at: number }>();
  for (const a of [...p.approvals].sort((x, y) => x.createdAt - y.createdAt || x.chunk - y.chunk)) {
    const s = sessions.get(a.signer) ?? { signer: a.signer, approvals: [], at: a.createdAt };
    (s.approvals as (typeof a.data)[])[a.chunk] = a.data;
    sessions.set(a.signer, s);
  }
  const ordered = [...sessions.values()].sort((x, y) => x.at - y.at);
  const proof = parsed.proof;
  const creatorSession = proof.kind === "approval" ? sessions.get(proof.signer) : undefined;
  let view = await client.create(draftOf(p), proof, creatorSession);
  const skipped: { signer: string; reason: string }[] = [];
  for (const s of ordered) {
    if (creatorSession && s.signer === creatorSession.signer) continue;
    try {
      view = await client.postApprovals(p.id, { signer: s.signer, approvals: s.approvals });
    } catch (e) {
      skipped.push({ signer: s.signer, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { view, skipped };
}
