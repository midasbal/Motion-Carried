import { createHash } from "node:crypto";
import {
  checkMessageProof,
  isPasskeyProof,
  type ProposalKind,
  treasurySigner,
} from "@motion-carried/core";
import { type PoolContext, stateForWrite } from "../context.js";
import { fail } from "../respond.js";
import { actionProof } from "./actions.js";
import { delegateStillSigns } from "./delegate.js";

/** The time a signed change says it was made, which must be close to the pool's clock. */
export function proofTime(raw: unknown, ctx: PoolContext): number {
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return fail("bad_request", "Give the time the proof was made, as whole unix seconds in `at`.");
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
 * Check a proof of `message`'s mathematics, then that its signer belongs to the treasury now.
 * Returns the signer's id.
 */
export async function requireSigner(
  ctx: PoolContext,
  t: { kind: ProposalKind; address: string },
  message: string,
  rawProof: unknown,
): Promise<string> {
  const proof = actionProof(rawProof);
  if (isPasskeyProof(proof) && !ctx.chain.webauthnVerifiers.includes(proof.verifier)) {
    return fail("proof_invalid", "This passkey proof names a verifier this pool does not know.");
  }
  const check = await checkMessageProof(message, proof, { origins: ctx.allowedOrigins });
  if (!check.ok) return fail("proof_invalid", `The proof does not hold: ${check.reason}.`);
  const state = await stateForWrite(ctx, t.kind, t.address);
  const signer = treasurySigner(state, proof, {
    ed25519: ctx.chain.ed25519Verifiers,
    webauthn: ctx.chain.webauthnVerifiers,
  });
  if (!signer) {
    return fail(
      "not_a_signer",
      "The proof is by a key that is not a current signer of this treasury.",
    );
  }
  await delegateStillSigns(ctx, signer);
  return signer;
}

/** What a proof is recorded under once it is spent: a hash of the parts that say what it was for. */
export const proofKey = (...parts: readonly (string | number)[]): string =>
  createHash("sha256").update(parts.join("|")).digest("hex");

/**
 * A proof is good once: record it as used, or refuse it when it already was. Called after the
 * proof has checked out and the signer is allowed, right before the change it authorizes, so a
 * stranger cannot fill the record and a refusal for another reason does not spend the proof.
 */
export async function spendProof(ctx: PoolContext, key: string, at: number): Promise<void> {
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
