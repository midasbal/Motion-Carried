import { verifyApproval } from "../accounts/approvals.js";
import { verifyClassicSignature } from "../classic/proposal.js";
import type { NetworkName } from "../network.js";
import {
  approvalSignerId,
  isClassicChunk,
  isSmartChunk,
  type Proposal,
  verifyProposal,
} from "../proposals/model.js";
import { checkProposerProof } from "./proof.js";
import { type PoolProposal, PoolTampered, type ProposerProof } from "./wire.js";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const tampered = (what: string): never => {
  throw new PoolTampered(`The pool sent data that does not check out, so it was refused: ${what}`);
};

/**
 * Verify everything a pool sent about a proposal and trust nothing in it. The id, every digest and
 * payload, every approval and the proposer proof are recomputed here. The pool's status is
 * checked only for consistency with the chunks; never use it to decide whether to execute (read
 * the chain and revalidate instead). Throws PoolTampered with a plain message.
 */
export async function verifyPoolProposal(
  raw: unknown,
  expect: { id?: string; network?: NetworkName; treasury?: string } = {},
): Promise<PoolProposal> {
  if (!isRecord(raw)) return tampered("the answer is not a proposal");
  const { proposal, proof, version, serverTime, ledger, number } = raw;
  if (!isRecord(proposal) || !isRecord(proof))
    return tampered("the proposal or its proof is missing");
  if (!Number.isSafeInteger(version) || (version as number) < 0)
    return tampered("no version number");
  if (!Number.isSafeInteger(serverTime)) return tampered("no server time");
  const p = proposal as unknown as Proposal;
  if (!Array.isArray(p.chunks) || !Array.isArray(p.approvals) || !Array.isArray(p.history)) {
    return tampered("the proposal lacks its chunks, approvals or history");
  }
  try {
    verifyProposal(p);
  } catch (e) {
    return tampered(`the proposal does not verify (${e instanceof Error ? e.message : String(e)})`);
  }
  if (expect.id !== undefined && p.id !== expect.id) {
    return tampered("it is a different proposal than the one asked for");
  }
  if (expect.network !== undefined && p.network !== expect.network) {
    return tampered("it is for a different network than the one asked for");
  }
  if (expect.treasury !== undefined && p.treasury !== expect.treasury) {
    return tampered("it is for a different treasury than the one asked for");
  }
  for (const a of p.approvals) {
    const chunk = p.chunks[a.chunk];
    if (!chunk) return tampered("an approval names a chunk that does not exist");
    const label = `approval by ${a.signer} on chunk ${a.chunk + 1}`;
    if (a.data.scheme === "smart") {
      if (!isSmartChunk(chunk.signable))
        return tampered(`${label} is the wrong kind for the chunk`);
      const check = await verifyApproval(chunk.signable, a.data.approval);
      if (!check.valid) return tampered(`${label} does not verify (${check.reason ?? "invalid"})`);
    } else if (a.data.scheme === "classic") {
      if (!isClassicChunk(chunk.signable))
        return tampered(`${label} is the wrong kind for the chunk`);
      if (!verifyClassicSignature(chunk.signable, a.data.signature)) {
        return tampered(`${label} does not verify`);
      }
    } else {
      return tampered(`${label} has an unknown scheme`);
    }
    if (approvalSignerId(a.data) !== a.signer) {
      return tampered(`${label} names a different signer than the one who signed`);
    }
  }
  checkChunkStates(p);
  const pr = proof as unknown as ProposerProof;
  const proofCheck = checkProposerProof(p, pr);
  if (!proofCheck.ok) return tampered(`the proposer proof fails (${proofCheck.reason})`);
  if (pr.kind === "approval" && !p.approvals.some((a) => a.signer === pr.signer)) {
    return tampered("the creator's approval, which is the proposer proof, is missing");
  }
  return {
    proposal: p,
    proof: pr,
    version: version as number,
    serverTime: serverTime as number,
    ...(Number.isSafeInteger(ledger) ? { ledger: ledger as number } : {}),
    // The pool's own running number: shown, never signed, never trusted for anything.
    ...(Number.isSafeInteger(number) && (number as number) > 0 ? { number: number as number } : {}),
  };
}

/**
 * The chunk records and the status must not contradict each other. A pool holds only chunks that are
 * pending, executed (with the transaction and ledger) or consumed (the authorization was used on chain
 * and no transaction is verified yet); a sent or failed chunk lives only with the executor.
 */
function checkChunkStates(p: Proposal): void {
  for (const c of p.chunks) {
    if (c.state === "executed") {
      if (!c.txHash || !Number.isSafeInteger(c.ledger)) {
        tampered("an executed chunk lacks its transaction or ledger");
      }
    } else if (c.state !== "pending" && c.state !== "consumed") {
      tampered(`a chunk is marked ${c.state}, which a pool never holds`);
    }
  }
  const executed = p.chunks.filter((c) => c.state === "executed").length;
  const all = executed === p.chunks.length;
  if ((p.status === "executed") !== all) tampered("the status disagrees with the chunks");
  if (p.status === "partially-executed" && executed === 0) {
    tampered("it is called partially executed but nothing was paid");
  }
  if (["draft", "collecting", "ready"].includes(p.status) && executed > 0) {
    tampered(`it is called ${p.status} but a chunk is marked executed`);
  }
}
