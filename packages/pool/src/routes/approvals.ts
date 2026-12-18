import {
  addApprovalSession,
  applyRevalidation,
  OPEN_STATUSES,
  POOL_LIMITS,
  revalidateProposal,
  signerAllowed,
} from "@motion-carried/core";
import { chainCall, mutate, type PoolContext, viewOf } from "../context.js";
import { infoFor } from "../events.js";
import { etagOf, fail, readBody, reply } from "../respond.js";
import { sessionOf } from "./session.js";

export async function approvals(ctx: PoolContext, req: Request, id: string): Promise<Response> {
  const raw = await readBody(req);
  const session = sessionOf(raw.session);
  const first = await ctx.store.get(id);
  if (!first) return fail("not_found", "No proposal has this id.");
  const p0 = first.proposal;
  if (!OPEN_STATUSES.includes(p0.status)) {
    return fail("wrong_state", `This proposal is ${p0.status} and takes no more approvals.`);
  }
  if (p0.chunks.some((c) => c.state === "executed")) {
    return fail(
      "wrong_state",
      "Part of this proposal has already been paid, so approvals can no longer be added.",
    );
  }
  if (session.approvals.length !== p0.chunks.length || session.approvals.some((a) => a === null)) {
    return fail(
      "invalid_approval",
      `This proposal has ${p0.chunks.length} chunks and a session must approve every one of them.`,
    );
  }
  if (new Set(p0.approvals.map((a) => a.signer)).size >= POOL_LIMITS.sessions) {
    return fail("wrong_state", `This proposal already holds ${POOL_LIMITS.sessions} approvers.`);
  }
  if (p0.approvals.some((a) => a.signer === session.signer)) {
    return fail("wrong_state", "This signer has already approved this proposal.");
  }
  // Cryptography first: a forged approval costs the pool no network reads.
  try {
    await addApprovalSession(p0, session, { now: ctx.now() });
  } catch (e) {
    return fail(
      "invalid_approval",
      `The approval does not verify: ${e instanceof Error ? e.message : "it is malformed"}`,
    );
  }
  const state = await chainCall(() => ctx.chain.state(p0.kind, p0.treasury));
  if (
    !signerAllowed(
      state,
      p0.chunks.map((c) => c.signable),
      session.signer,
    )
  ) {
    return fail(
      "not_a_signer",
      "This signer is not a current signer for every rule this proposal uses, so the approval is refused.",
    );
  }
  const t = ctx.now();
  const saved = await mutate(
    ctx,
    id,
    async (s) => {
      let p = s.proposal;
      if (!OPEN_STATUSES.includes(p.status))
        fail("wrong_state", `This proposal is ${p.status} and takes no more approvals.`);
      if (p.approvals.some((a) => a.signer === session.signer))
        fail("wrong_state", "This signer has already approved this proposal.");
      try {
        p = await addApprovalSession(p, session, {
          now: t,
          ledger: "ledger" in state ? state.ledger : 0,
          ...("rules" in state ? { rules: state.rules } : {}),
        });
      } catch (e) {
        return fail(
          "invalid_approval",
          `The approval does not verify: ${e instanceof Error ? e.message : "it is malformed"}`,
        );
      }
      if (p.chunks.every((c) => c.state === "pending"))
        p = applyRevalidation(p, revalidateProposal(p, state), t);
      return p;
    },
    (next) => infoFor(next, state),
  );
  return reply(200, viewOf(ctx, saved, "ledger" in state ? state.ledger : undefined), {
    etag: etagOf(saved.version),
  });
}
