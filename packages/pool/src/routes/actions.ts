import { createHash } from "node:crypto";
import {
  type ActionProof,
  applyRevalidation,
  cancelProposal,
  checkActionProof,
  isPasskeyProof,
  OPEN_STATUSES,
  type PasskeyActionProof,
  type Proposal,
  passkeyProofId,
  proofSigner,
  revalidateProposal,
  short,
  signerAllowed,
  TransitionRefused,
  toHex,
  withdrawApprovals,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { readAccess } from "../auth.js";
import { mutate, type PoolContext, stateForWrite, viewOf } from "../context.js";
import { etagOf, fail, isRecord, readBody, reply } from "../respond.js";
import { delegateStillSigns } from "./delegate.js";

export function actionProof(v: unknown): ActionProof {
  if (
    isRecord(v) &&
    v.kind === "webauthn" &&
    typeof v.verifier === "string" &&
    typeof v.keyData === "string" &&
    typeof v.signature === "string"
  ) {
    return { kind: "webauthn", verifier: v.verifier, keyData: v.keyData, signature: v.signature };
  }
  if (!isRecord(v) || typeof v.publicKey !== "string" || typeof v.signature !== "string") {
    return fail(
      "proof_required",
      "This needs a signature from the signer's key: {publicKey, signature} for a G key, or a passkey proof.",
    );
  }
  return { publicKey: v.publicKey, signature: v.signature };
}

/**
 * The time a cancel or withdraw proof says it was made. A request without it is from a client that
 * signs the older message, which had no time and could be replayed; it is refused with a way forward.
 */
function stampOf(raw: unknown, ctx: PoolContext): number {
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return fail(
      "bad_request",
      "This request needs `at`, the unix second the proof was made. The signed message now carries that time; update your client and sign again.",
    );
  }
  if (Math.abs(ctx.now() - raw) > ctx.lim.webhookProofSkewSeconds) {
    return fail(
      "proof_invalid",
      "The proof's time is too far from the pool's clock. Sign again with the current time.",
    );
  }
  return raw;
}

/**
 * A proof is good once: record it as used, or refuse it when it already was. Called after the
 * proof has checked out and the signer is allowed, right before the change it authorizes, so a
 * stranger cannot fill the record and a refusal for another reason does not spend the proof.
 */
async function spendProof(
  ctx: PoolContext,
  action: "cancel" | "withdraw",
  p: Proposal,
  who: string,
  at: number,
): Promise<void> {
  const key = createHash("sha256")
    .update(`${action}|${p.network}|${p.id}|${who}|${at}`)
    .digest("hex");
  const fresh = await ctx.store.useWebhookProof(
    key,
    ctx.now(),
    at + ctx.lim.webhookProofSkewSeconds + 1,
  );
  if (!fresh) {
    fail(
      "proof_invalid",
      "This proof was already used. Sign again with the current time; a proof works once.",
    );
  }
}

/** The signer id a passkey proof stands for. */
const passkeyId = (p: PasskeyActionProof): string => passkeyProofId(p);

/** Short name for the history: who asked. */
const whoIs = (proof: ActionProof): string =>
  isPasskeyProof(proof) ? `passkey ${proof.keyData.slice(130, 138)}` : short(proof.publicKey);

/** The signer ids a G key can be, for the approvals it could have given. */
function idsOfKey(p: Proposal, publicKey: string, verifiers: readonly string[]): string[] {
  if (p.kind === "classic") return [publicKey];
  const raw = toHex(StrKey.decodeEd25519PublicKey(publicKey));
  return [`delegated:${publicKey}`, ...verifiers.map((v) => `external:${v}:${raw}`)];
}

/**
 * POST /v1/proposals/{id}/cancel. The creator, or any current signer of the treasury, signs the
 * cancel message with a G key. Why any current signer: the signers control the treasury together, a
 * proposal they no longer want should be removable by them even if its creator is gone, and cancelling
 * moves no funds. It is also recorded who did it, so a signer cancelling others' work is visible.
 * A passkey signer proves it with a WebAuthn assertion over the same message.
 * Cancelling ends the pool's record; it does not unsign. Approvals already shared stay valid until
 * the proposal expires, and an execution the chain shows is still recorded.
 * The proof carries the time it was made (`at`): the pool refuses one far from its clock and takes
 * each proof once, so a copy of it cannot cancel the proposal again, or a later one by replay.
 */
export async function cancel(ctx: PoolContext, req: Request, id: string): Promise<Response> {
  const raw = await readBody(req);
  const proof = actionProof(raw.proof);
  const at = stampOf(raw.at, ctx);
  const reason =
    typeof raw.reason === "string" && raw.reason.length <= 200 ? raw.reason.trim() : undefined;
  if (raw.reason !== undefined && reason === undefined) {
    return fail("too_large", "A reason is at most 200 characters.");
  }
  const first = await ctx.store.get(id);
  // A proposal of a private treasury is answered as an id nobody has until a read token is shown.
  if (!first || !(await readAccess(ctx, req).may(first.proposal.treasury))) {
    return fail("not_found", "No proposal has this id.");
  }
  const p0 = first.proposal;
  if (isPasskeyProof(proof) && !ctx.chain.webauthnVerifiers.includes(proof.verifier)) {
    return fail("proof_invalid", "This passkey proof names a verifier this pool does not know.");
  }
  const check = await checkActionProof("cancel", { ...p0, at }, proof, {
    origins: ctx.allowedOrigins,
  });
  if (!check.ok) return fail("proof_invalid", `The proof does not hold: ${check.reason}.`);
  if (!OPEN_STATUSES.includes(p0.status)) {
    return fail("wrong_state", `This proposal is ${p0.status}, so there is nothing to cancel.`);
  }
  let allowed = isPasskeyProof(proof)
    ? passkeyId(proof) === p0.creator
    : proof.publicKey === p0.creator;
  if (!allowed) {
    const state = await stateForWrite(ctx, p0.kind, p0.treasury);
    const chunks = p0.chunks.map((c) => c.signable);
    if (isPasskeyProof(proof)) {
      allowed = signerAllowed(state, chunks, passkeyId(proof));
    } else {
      const member = proofSigner(
        state,
        chunks,
        { kind: "ed25519", publicKey: proof.publicKey, signature: proof.signature },
        ctx.chain.ed25519Verifiers,
      );
      allowed = member !== undefined;
      if (member !== undefined) await delegateStillSigns(ctx, member);
    }
  }
  if (!allowed) {
    return fail(
      "not_a_signer",
      "Only the creator or a current signer of this treasury can cancel a proposal.",
    );
  }
  const who = whoIs(proof);
  await spendProof(
    ctx,
    "cancel",
    p0,
    isPasskeyProof(proof) ? passkeyId(proof) : proof.publicKey,
    at,
  );
  const saved = await mutate(ctx, id, async (s) => {
    if (!OPEN_STATUSES.includes(s.proposal.status)) {
      return fail(
        "wrong_state",
        `This proposal is ${s.proposal.status}, so there is nothing to cancel.`,
      );
    }
    try {
      return cancelProposal(
        s.proposal,
        `Cancelled by ${who}${reason ? `: ${reason}` : ""}`,
        ctx.now(),
      );
    } catch (e) {
      if (e instanceof TransitionRefused) return fail("wrong_state", e.message);
      throw e;
    }
  });
  return reply(200, viewOf(ctx, saved), { etag: etagOf(saved.version) });
}

/**
 * POST /v1/proposals/{id}/withdraw. A signer takes their own approvals out of the pool's record by
 * signing the withdraw message with the G key behind them. Honest limit: this removes the approval
 * from this pool. Anyone who already copied it can still use it until the proposal expires, so a
 * withdrawal is housekeeping, not revocation. For a classic proposal the real revocation is to
 * consume its sequence number; for a smart one it is to change the rules the proposal depends on.
 * Like a cancel, the proof carries its time and works once: a signer who approves again later is
 * not removed by someone replaying the old proof.
 */
export async function withdraw(ctx: PoolContext, req: Request, id: string): Promise<Response> {
  const raw = await readBody(req);
  const proof = actionProof(raw.proof);
  const at = stampOf(raw.at, ctx);
  const signer = raw.signer;
  if (typeof signer !== "string" || signer.length === 0 || signer.length > 400) {
    return fail("bad_request", "Name the signer whose approval is withdrawn.");
  }
  const first = await ctx.store.get(id);
  // A proposal of a private treasury is answered as an id nobody has until a read token is shown.
  if (!first || !(await readAccess(ctx, req).may(first.proposal.treasury))) {
    return fail("not_found", "No proposal has this id.");
  }
  const p0 = first.proposal;
  if (isPasskeyProof(proof) && !ctx.chain.webauthnVerifiers.includes(proof.verifier)) {
    return fail("proof_invalid", "This passkey proof names a verifier this pool does not know.");
  }
  const check = await checkActionProof("withdraw", { ...p0, at }, proof, {
    origins: ctx.allowedOrigins,
  });
  if (!check.ok) return fail("proof_invalid", `The proof does not hold: ${check.reason}.`);
  const mine = isPasskeyProof(proof)
    ? [passkeyId(proof)]
    : idsOfKey(p0, proof.publicKey, ctx.chain.ed25519Verifiers);
  if (!mine.includes(signer)) {
    return fail(
      "not_a_signer",
      "This key is not the signer behind that approval, so it cannot withdraw it.",
    );
  }
  if (first.proof.kind === "approval" && first.proof.signer === signer) {
    return fail(
      "wrong_state",
      "This approval is the creator's proof for the proposal. Cancel the proposal instead.",
    );
  }
  if (!p0.approvals.some((a) => a.signer === signer)) {
    return fail("not_found", "This signer has no approval on the proposal.");
  }
  await delegateStillSigns(ctx, signer);
  const state = await stateForWrite(ctx, p0.kind, p0.treasury);
  await spendProof(ctx, "withdraw", p0, signer, at);
  const saved = await mutate(ctx, id, async (s) => {
    if (!OPEN_STATUSES.includes(s.proposal.status)) {
      return fail("wrong_state", `This proposal is ${s.proposal.status}.`);
    }
    try {
      const t = ctx.now();
      const p = withdrawApprovals(s.proposal, signer, t);
      return applyRevalidation(p, revalidateProposal(p, state), t);
    } catch (e) {
      if (e instanceof TransitionRefused) return fail("wrong_state", e.message);
      throw e;
    }
  });
  return reply(200, viewOf(ctx, saved), { etag: etagOf(saved.version) });
}
