import {
  addApprovalSession,
  applyRevalidation,
  approvalsNeeded,
  type CreateRequest,
  checkProposerProofAny,
  hasControls,
  MAX_EXPIRY_AHEAD_LEDGERS,
  newProposal,
  openProposal,
  POOL_LIMITS,
  type Proposal,
  type ProposerProof,
  proofSigner,
  revalidateProposal,
  sessionPasskeyProblem,
  verifyProposal,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { readAccess } from "../auth.js";
import {
  limited,
  type PoolContext,
  refusalText,
  stateForWrite,
  treasuryKnown,
  viewOf,
} from "../context.js";
import { FIXED } from "../limits.js";
import { etagOf, fail, isRecord, readBody, reply } from "../respond.js";
import { StoreConflict } from "../store.js";
import { delegateStillSigns } from "./delegate.js";
import { sessionOf } from "./session.js";

export async function create(ctx: PoolContext, req: Request, ip: string): Promise<Response> {
  const raw = await readBody(req);
  const { draft, proof, session } = raw as unknown as Partial<CreateRequest>;
  if (!isRecord(draft)) return fail("bad_request", "The request needs a draft proposal.");
  if (!isRecord(proof))
    return fail(
      "proof_required",
      "A new proposal must come with a proof that a current signer made it.",
    );
  const d = draft as unknown as CreateRequest["draft"];
  if (d.version !== 1 || (d.kind !== "smart" && d.kind !== "classic") || !Array.isArray(d.chunks)) {
    return fail("bad_request", "The draft is not a version 1 proposal.");
  }
  if (d.network !== ctx.chain.network.name) {
    return fail("bad_request", `This pool serves ${ctx.chain.network.name} only.`);
  }
  if (d.chunks.length === 0 || d.chunks.length > POOL_LIMITS.chunks) {
    return fail("too_large", `A proposal holds 1 to ${POOL_LIMITS.chunks} chunks.`);
  }
  if (
    d.label !== undefined &&
    (typeof d.label !== "string" || d.label.length > POOL_LIMITS.label)
  ) {
    return fail("too_large", `A label is at most ${POOL_LIMITS.label} characters.`);
  }
  if (typeof d.label === "string" && hasControls(d.label)) {
    return fail(
      "bad_request",
      "A label is plain text on one line: it may not hold control characters, line breaks or invisible direction marks.",
    );
  }
  if (d.headroom !== undefined) {
    const size = Array.isArray(d.headroom) ? JSON.stringify(d.headroom).length : Infinity;
    if (size > FIXED.maxHeadroomJson) {
      return fail("too_large", "The headroom list of a proposal is too long.");
    }
  }
  if (typeof d.creator !== "string" || d.creator.length === 0 || d.creator.length > 400) {
    return fail("bad_request", "The draft needs a creator.");
  }
  const t = ctx.now();
  if (!Number.isSafeInteger(d.createdAt) || Math.abs(d.createdAt - t) > ctx.lim.clockSkewSeconds) {
    return fail(
      "invalid_proposal",
      "The proposal's creation time is too far from the pool's clock. Check your device's time.",
    );
  }
  let built: Proposal;
  try {
    built = newProposal({
      kind: d.kind,
      network: d.network,
      creator: d.creator,
      createdAt: d.createdAt,
      chunks: d.chunks,
      ...(d.label === undefined ? {} : { label: d.label }),
      ...(d.headroom === undefined ? {} : { headroom: d.headroom }),
    });
    verifyProposal(built);
  } catch (e) {
    return fail(
      "invalid_proposal",
      `The proposal does not verify: ${refusalText(e, "it is not a well-formed proposal, so check that every chunk is whole and the draft is the one the app made")}.`,
    );
  }
  if (built.id !== d.id || built.treasury !== d.treasury) {
    return fail(
      "invalid_proposal",
      "The id or treasury in the draft is not the one its contents give.",
    );
  }
  const check = await checkProposerProofAny(built, proof as unknown as ProposerProof, {
    origins: ctx.allowedOrigins,
  });
  if (!check.ok) return fail("proof_invalid", `The proof does not hold: ${check.reason}.`);
  const pr = proof as unknown as ProposerProof;
  const treasuryOk =
    d.kind === "smart"
      ? StrKey.isValidContract(built.treasury)
      : StrKey.isValidEd25519PublicKey(built.treasury);
  if (!treasuryOk)
    return fail("invalid_proposal", "The treasury address is not valid for this kind of proposal.");

  if (pr.kind === "approval") {
    // Cryptography first: the creator's own approval is checked before any network read.
    if (!isRecord(session))
      return fail("proof_required", "An approval proof comes with the creator's approval session.");
    const s = sessionOf(session);
    if (s.signer !== pr.signer)
      return fail("proof_invalid", "The session is by a different signer than the proof.");
    const wrongSite = sessionPasskeyProblem(s, { origins: ctx.allowedOrigins });
    if (wrongSite)
      return fail("invalid_approval", `The creator's approval does not verify: ${wrongSite}.`);
    try {
      await addApprovalSession(openProposal(built, t), s, { now: t });
    } catch (e) {
      return fail(
        "invalid_approval",
        `The creator's approval does not verify: ${refusalText(e, "it is not a well-formed approval")}.`,
      );
    }
  }
  // A proposal that exists is answered with its view only to a reader the treasury lets in. A
  // proof and the proposal's contents travel in every exported file, so holding them proves nothing
  // about who may read a private treasury: without read access the request goes down the normal
  // path, which ends at the signer check like any new draft.
  const access = readAccess(ctx, req);
  const known = await ctx.store.get(built.id);
  if (known && (await access.may(built.treasury))) {
    return reply(200, viewOf(ctx, known), { etag: etagOf(known.version) });
  }

  if ((await ctx.store.countOpen(built.network, built.treasury)) >= ctx.lim.openPerTreasury) {
    return fail(
      "wrong_state",
      `This treasury already has ${ctx.lim.openPerTreasury} open proposals. Finish or let some expire first.`,
    );
  }
  if ((await ctx.store.countStored(built.network, built.treasury)) >= ctx.lim.storedPerTreasury) {
    return fail(
      "wrong_state",
      `This treasury already has ${ctx.lim.storedPerTreasury} proposals stored that paid nothing. Ended ones are cleared ${Math.round(ctx.retention / 86400)} days after they end; ones that paid do not count.`,
    );
  }
  const state = await stateForWrite(ctx, built.kind, built.treasury);
  if ("ledger" in state) {
    if (built.expiry.value <= state.ledger + 6)
      return fail("invalid_proposal", "The proposal expires too soon to be approved.");
    if (built.expiry.value > state.ledger + MAX_EXPIRY_AHEAD_LEDGERS + 100) {
      return fail(
        "invalid_proposal",
        "The proposal expires further ahead than the network allows.",
      );
    }
    for (const c of built.chunks) {
      if ("wasmHash" in c.signable && c.signable.wasmHash !== state.wasmHash) {
        return fail(
          "invalid_proposal",
          "The treasury's code is not the one this proposal was made for.",
        );
      }
    }
  } else {
    if (built.expiry.value === 0)
      return fail("invalid_proposal", "A classic proposal needs an expiry time.");
    if (built.expiry.value <= t + 60 || built.expiry.value > t + FIXED.maxClassicLifetimeSeconds) {
      return fail(
        "invalid_proposal",
        `A classic proposal must expire between a minute and ${FIXED.maxClassicLifetimeSeconds / 86400} days from now.`,
      );
    }
  }
  const signer = proofSigner(
    state,
    built.chunks.map((c) => c.signable),
    pr,
    ctx.chain.ed25519Verifiers,
    ctx.chain.webauthnVerifiers,
  );
  if (signer === undefined) {
    return fail(
      "not_a_signer",
      "The proof is by a key that is not a current signer of this treasury, so the proposal is refused.",
    );
  }
  await delegateStillSigns(ctx, signer);
  // Only now, with membership shown, does the request cost the treasury's or the creator's budget.
  // A stranger can never use up the allowance of a treasury they have no key in.
  limited(
    ctx.limiters.createsByTreasury.hit(`${built.network}:${built.treasury}`),
    "new proposals for this treasury",
  );
  limited(
    ctx.limiters.createsByCreator.hit(`${built.network}:${signer}`),
    "new proposals from this signer",
  );
  // A signer of any treasury (on a test network anyone can make one) is still bounded as a whole:
  // by the address the request comes from, by the pool as a whole, and by the rows it keeps.
  limited(ctx.limiters.createsByIp.hit(ip), "new proposals from this address");
  limited(
    ctx.limiters.createsGlobal.hit(await treasuryKnown(ctx, built.network, built.treasury)),
    "new proposals to this pool",
  );
  const held = (await ctx.store.stats()).proposals;
  if (held >= ctx.lim.maxProposals) {
    return fail(
      "rate_limited",
      "This pool keeps as many proposals as it is set to hold. Try again after old ones are cleared, or run your own pool.",
      { retryAfter: 3600 },
    );
  }
  // The last share of the room is for treasuries the pool already has a reason to keep: one that paid
  // something, or one with books. A stranger who fills the rest with throwaway treasuries cannot
  // shut those out.
  if (held >= ctx.lim.maxProposals * (1 - ctx.lim.reservedShare)) {
    if (!(await treasuryKnown(ctx, built.network, built.treasury))) {
      return fail(
        "rate_limited",
        "This pool is nearly full and keeps the rest of its room for treasuries that have paid something or have books here. Try again after old proposals are cleared, or run your own pool.",
        { retryAfter: 3600 },
      );
    }
  }
  // The room is also counted in bytes: proposals differ in size by a long way, so a count alone
  // would let a few very large ones fill the disk.
  const used = (await ctx.store.footprint()).databaseBytes;
  if (used !== undefined) {
    const full = used >= ctx.lim.maxDatabaseBytes;
    const nearly = used >= ctx.lim.maxDatabaseBytes * (1 - ctx.lim.reservedShare);
    if (full || (nearly && !(await treasuryKnown(ctx, built.network, built.treasury)))) {
      return fail(
        "rate_limited",
        full
          ? "This pool's storage is full. Try again after old proposals are cleared, or run your own pool."
          : "This pool's storage is nearly full and keeps the rest for treasuries that have paid something or have books here. Try again after old proposals are cleared, or run your own pool.",
        { retryAfter: 3600 },
      );
    }
  }
  let p = openProposal(built, t);
  if (pr.kind === "approval") {
    if (!isRecord(session))
      return fail("proof_required", "An approval proof comes with the creator's approval session.");
    const s = sessionOf(session);
    if (s.signer !== pr.signer)
      return fail("proof_invalid", "The session is by a different signer than the proof.");
    try {
      p = await addApprovalSession(p, s, {
        now: t,
        ledger: "ledger" in state ? state.ledger : 0,
        ...("rules" in state ? { rules: state.rules } : {}),
      });
    } catch (e) {
      return fail(
        "invalid_approval",
        `The creator's approval does not verify: ${refusalText(e, "it is not a well-formed approval")}.`,
      );
    }
  }
  let need: number | null = null;
  try {
    const rv = revalidateProposal(p, state);
    need = approvalsNeeded(rv);
    p = applyRevalidation(p, rv, t);
  } catch (e) {
    // A proposal that cannot be revalidated yet stays collecting; what went wrong is logged, so a
    // bug in revalidation is not mistaken for a proposal that was merely early.
    console.error(
      "pool: a new proposal could not be revalidated:",
      e instanceof Error ? e.message : String(e),
    );
  }
  try {
    const version = await ctx.store.put({ proposal: p, proof: pr, updatedAt: t }, null, {
      need,
      ...("ledger" in state ? { ledger: state.ledger } : {}),
    });
    ctx.kick();
    const stored = await ctx.store.get(p.id);
    return reply(
      201,
      viewOf(
        ctx,
        stored ?? { proposal: p, proof: pr, version, updatedAt: t, number: 0 },
        "ledger" in state ? state.ledger : undefined,
      ),
      { etag: etagOf(version) },
    );
  } catch (e) {
    if (!(e instanceof StoreConflict)) throw e;
    const again = await ctx.store.get(built.id);
    if (!again) throw e;
    if (!(await access.may(built.treasury))) {
      return fail(
        "wrong_state",
        "This proposal already exists. This treasury's reads are private, so it is shown only with a read token.",
      );
    }
    return reply(200, viewOf(ctx, again), { etag: etagOf(again.version) });
  }
}
