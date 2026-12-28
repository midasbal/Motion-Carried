import {
  addApprovalSession,
  applyRevalidation,
  OPEN_STATUSES,
  POOL_LIMITS,
  type Proposal,
  revalidateProposal,
  sessionPasskeyProblem,
  signerAllowed,
} from "@motion-carried/core";
import { readAccess } from "../auth.js";
import { mutate, type PoolContext, refusalText, stateForWrite, viewOf } from "../context.js";
import { infoFor } from "../events.js";
import { etagOf, fail, readBody, reply, strangerKey } from "../respond.js";
import { delegateStillSigns } from "./delegate.js";
import { sessionOf } from "./session.js";

/** An earlier approval stops a signer approving again, unless it is a delegate's signed entry, which lapses. */
const blocksReapproval = (p: Proposal, signer: string): boolean =>
  p.approvals.some(
    (a) =>
      a.signer === signer && !(a.data.scheme === "smart" && a.data.approval.kind === "delegated"),
  );

export async function approvals(
  ctx: PoolContext,
  req: Request,
  ip: string,
  id: string,
): Promise<Response> {
  const raw = await readBody(req);
  const session = sessionOf(raw.session);
  const first = await ctx.store.get(id);
  // A proposal of a private treasury is answered as an id nobody has until a read token is shown.
  if (!first || !(await readAccess(ctx, req).may(first.proposal.treasury))) {
    return fail("not_found", "No proposal has this id.");
  }
  const p0 = first.proposal;
  if (!OPEN_STATUSES.includes(p0.status)) {
    return fail("wrong_state", `This proposal is ${p0.status} and takes no more approvals.`);
  }
  // A chunk that already ran needs no approval (its authorization is spent), so a signer can still
  // approve the chunks that are left: this is how a signer who left after the first chunk is replaced.
  if (session.approvals.length !== p0.chunks.length) {
    return fail(
      "invalid_approval",
      `This proposal has ${p0.chunks.length} chunks and a session lists one entry for each of them.`,
    );
  }
  if (new Set(p0.approvals.map((a) => a.signer)).size >= POOL_LIMITS.sessions) {
    return fail("wrong_state", `This proposal already holds ${POOL_LIMITS.sessions} approvers.`);
  }
  // A delegate whose signed entry has lapsed may approve again; whether it has is decided from the
  // ledger, so those signers are checked after the chain is read, everyone else right away.
  if (blocksReapproval(p0, session.signer)) {
    return fail("wrong_state", "This signer has already approved this proposal.");
  }
  const renewing = p0.approvals.some((a) => a.signer === session.signer);
  // A passkey approval must have been made on one of the sites this pool serves (the sites it
  // already lets write from a browser): its own origin and relying party id are checked here, since
  // the chain's verifier does not look at them.
  const wrongSite = sessionPasskeyProblem(session, { origins: ctx.allowedOrigins });
  if (wrongSite) return fail("invalid_approval", `The approval does not verify: ${wrongSite}.`);
  // Cryptography first: a forged approval costs the pool no network reads, a renewal included.
  // One that does not verify is counted against the address like a key that is not a signer.
  const verifies = async (ledger?: number): Promise<void> => {
    try {
      await addApprovalSession(p0, session, {
        now: ctx.now(),
        ...(ledger === undefined ? {} : { ledger }),
      });
    } catch (e) {
      if (renewing) ctx.limiters.strangerProofs.hit(strangerKey(ip));
      fail(
        "invalid_approval",
        `The approval does not verify: ${refusalText(e, "it is not a well-formed approval")}.`,
      );
    }
  };
  await verifies();
  // A renewal is also checked against the ledger (whether the entry it replaces has lapsed), which
  // needs the chain: that read comes only after the signature has held.
  const early = renewing ? await stateForWrite(ctx, p0.kind, p0.treasury) : undefined;
  if (early && "ledger" in early) await verifies(early.ledger);
  const state = early ?? (await stateForWrite(ctx, p0.kind, p0.treasury));
  // Only the chunks still to run count: a rule an executed chunk used may be gone by now.
  if (
    !signerAllowed(
      state,
      p0.chunks.filter((c) => c.state !== "executed").map((c) => c.signable),
      session.signer,
    )
  ) {
    return fail(
      "not_a_signer",
      "This signer is not a current signer for every rule the chunks still to run use, so the approval is refused.",
    );
  }
  // A wallet signer counts only while its key can still sign for its own account, as for every
  // other signed change here.
  await delegateStillSigns(ctx, session.signer);
  const t = ctx.now();
  const saved = await mutate(
    ctx,
    id,
    async (s) => {
      let p = s.proposal;
      if (!OPEN_STATUSES.includes(p.status))
        fail("wrong_state", `This proposal is ${p.status} and takes no more approvals.`);
      if (blocksReapproval(p, session.signer))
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
          `The approval does not verify: ${refusalText(e, "it is not a well-formed approval")}.`,
        );
      }
      return applyRevalidation(p, revalidateProposal(p, state), t);
    },
    (next) => infoFor(next, state),
  );
  return reply(200, viewOf(ctx, saved, "ledger" in state ? state.ledger : undefined), {
    etag: etagOf(saved.version),
  });
}
