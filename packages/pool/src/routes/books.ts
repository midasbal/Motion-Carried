import {
  BOOKS_LIMITS,
  type BookRegisterRequest,
  type BookStatus,
  bookMessage,
  canonicalJson,
  checkMessageProof,
  isPasskeyProof,
  type MovementPage,
  type NetworkName,
  PoolError,
  type ProposalKind,
  sha256,
  toHex,
  treasurySigner,
  utf8,
  verifyCreation,
} from "@motion-carried/core";
import { type BookState, bookStatement } from "@motion-carried/indexer";
import { StrKey } from "@stellar/stellar-sdk";
import { chainCall, limited, type PoolContext } from "../context.js";
import {
  BASE_HEADERS,
  etagMatches,
  etagOf,
  fail,
  notModified,
  readBody,
  reply,
} from "../respond.js";
import { actionProof } from "./actions.js";

function treasuryOf(address: string): { kind: ProposalKind; address: string } {
  if (StrKey.isValidContract(address)) return { kind: "smart", address };
  if (StrKey.isValidEd25519PublicKey(address)) return { kind: "classic", address };
  return fail("bad_request", "Give the treasury address, as C... or G....");
}

function booksOf(ctx: PoolContext): NonNullable<PoolContext["books"]> {
  if (!ctx.books) return fail("not_found", "This pool does not keep books.");
  return ctx.books;
}

export const statusOf = (ctx: PoolContext, s: BookState): BookStatus => ({
  network: s.registration.network,
  treasury: s.registration.treasury,
  kind: s.registration.kind,
  fromLedger: s.registration.fromLedger,
  atCreation: s.registration.atCreation,
  ...(s.registration.creationTx === undefined ? {} : { creationTx: s.registration.creationTx }),
  registeredAt: s.registration.registeredAt,
  throughLedger: s.throughLedger,
  movements: s.movements,
  gaps: s.gaps,
  unknownEffects: s.unknownEffects,
  ...(s.startsAtCreation === undefined ? {} : { startsAtCreation: s.startsAtCreation }),
  lastSyncAt: s.lastSyncAt,
  ...(s.lastError === undefined ? {} : { lastError: s.lastError }),
  crossChecks: s.crossChecks,
  authority: s.authority,
  version: s.version,
  serverTime: ctx.now(),
});

/** A keyed hash of the address a request came from, to count books per address without keeping addresses. */
const registrantOf = (ctx: PoolContext, ip: string): string =>
  toHex(sha256(utf8(`${ctx.registrantSalt}|${ip}`))).slice(0, 24);

/**
 * Ask the pool to keep a treasury's books. Anyone may ask for a treasury the pool does not keep yet:
 * it only asks the pool to read public data. What stops abuse is the checks: the address must be a
 * real account or a smart account the product knows, the pool and each address have a ceiling on
 * the books they keep, and the opening is verified rather than claimed.
 *
 * The opening: with `creationTx` the pool reads that transaction from the chain and checks that it
 * created this treasury; its ledger becomes the start and the opening is zero. Without it the books
 * start at the latest ledger (never earlier than the RPC keeps) with no verified opening, and a
 * statement asks for a stated checkpoint. A registration that exists changes only with such a proof
 * of creation, or a proof by a current signer of the treasury: a stranger can neither rewrite it
 * nor claim an opening for it.
 */
export async function registerBook(ctx: PoolContext, req: Request, ip: string): Promise<Response> {
  const books = booksOf(ctx);
  const body = await readBody(req);
  const draft = body as unknown as Partial<BookRegisterRequest>;
  if (typeof draft.treasury !== "string") return fail("bad_request", "Give the treasury address.");
  const t = treasuryOf(draft.treasury);
  const network = ctx.chain.network.name;
  const fromRaw = draft.fromLedger;
  if (fromRaw !== undefined && (!Number.isInteger(fromRaw) || fromRaw < 0 || fromRaw > 2 ** 31)) {
    return fail("bad_request", "`fromLedger` is a whole ledger number.");
  }
  if (draft.creationTx !== undefined && typeof draft.creationTx !== "string") {
    return fail("bad_request", "`creationTx` is a transaction hash.");
  }
  if (draft.at !== undefined && !Number.isInteger(draft.at)) {
    return fail("bad_request", "`at` is whole unix seconds.");
  }
  // Every registration and every attempt to change one costs the pool reads of the chain.
  limited(ctx.limiters.registrations.hit(ip), "registrations from this address");
  const known = await ctx.store.getBook(network, t.address);
  let creation: number | undefined;
  if (draft.creationTx !== undefined) {
    const check = await chainCall(() =>
      verifyCreation(books.env, t.kind, t.address, draft.creationTx as string),
    );
    if (!check.ok) return fail("invalid_proposal", check.message);
    creation = check.ledger;
  }
  const oldest = t.kind === "smart" ? await chainCall(() => ctx.chain.oldestLedger()) : 0;
  const latest = t.kind === "smart" ? await chainCall(() => ctx.chain.ledger()) : 0;
  if (t.kind === "smart" && fromRaw !== undefined && fromRaw > latest) {
    return fail("bad_request", `Ledger ${fromRaw} has not closed yet (the latest is ${latest}).`);
  }
  // The start: the creation ledger when it was shown, else what was asked, never before the RPC keeps.
  const start =
    t.kind === "classic" ? 0 : (creation ?? Math.max(oldest, Math.min(fromRaw ?? latest, latest)));

  if (!known) {
    if ((await ctx.store.countBooks()) >= ctx.lim.maxTreasuries) {
      return fail(
        "too_large",
        `This pool keeps books for at most ${ctx.lim.maxTreasuries} treasuries and is full.`,
      );
    }
    const registrant = registrantOf(ctx, ip);
    if ((await ctx.store.countBooksBy(registrant)) >= ctx.lim.booksPerAddress) {
      return fail(
        "too_large",
        `One address may have at most ${ctx.lim.booksPerAddress} books kept at once on this pool.`,
      );
    }
    const verdict = await chainCall(() => books.inspect(t.address, t.kind));
    if (!verdict.ok) return fail("invalid_proposal", verdict.message);
    const { state, created } = await ctx.store.registerBook({
      network,
      treasury: t.address,
      kind: t.kind,
      fromLedger: start,
      atCreation: creation !== undefined,
      ...(creation !== undefined ? { creationTx: draft.creationTx as string } : {}),
      registeredAt: ctx.now(),
      registrant,
    });
    ctx.wake();
    return reply(created ? 201 : 200, statusOf(ctx, state), { etag: etagOf(state.version) });
  }

  // A registration that exists. A request that would change nothing is answered as it stands.
  const reg = known.registration;
  const earlier = t.kind === "smart" && start < reg.fromLedger;
  const newCreation = creation !== undefined && !reg.atCreation;
  if (!earlier && !newCreation) {
    return reply(200, statusOf(ctx, known), { etag: etagOf(known.version) });
  }
  if (creation === undefined) await requireSigner(ctx, t, draft);
  const state = await ctx.store.reviseBook(network, t.address, {
    fromLedger: start,
    atCreation: creation !== undefined,
    ...(creation !== undefined ? { creationTx: draft.creationTx as string } : {}),
  });
  ctx.wake();
  return reply(200, statusOf(ctx, state), { etag: etagOf(state.version) });
}

/** A change without a creation proof needs a proof by a current signer, good once, made just now. */
async function requireSigner(
  ctx: PoolContext,
  t: { kind: ProposalKind; address: string },
  draft: Partial<BookRegisterRequest>,
): Promise<void> {
  if (draft.proof === undefined || draft.at === undefined) {
    return fail(
      "proof_required",
      "This treasury is already kept, and a stranger cannot change how. Give the transaction that created it (creationTx), or a proof by a current signer (proof and at).",
    );
  }
  if (Math.abs(ctx.now() - draft.at) > ctx.lim.webhookProofSkewSeconds) {
    return fail(
      "proof_invalid",
      "The proof's time is too far from the pool's clock. Sign again with the current time.",
    );
  }
  const proof = actionProof(draft.proof);
  if (isPasskeyProof(proof) && !ctx.chain.webauthnVerifiers.includes(proof.verifier)) {
    return fail("proof_invalid", "This passkey proof names a verifier this pool does not know.");
  }
  const message = bookMessage({
    network: ctx.chain.network.name,
    treasury: t.address,
    fromLedger: draft.fromLedger ?? 0,
    creationTx: draft.creationTx,
    at: draft.at,
  });
  const check = await checkMessageProof(message, proof);
  if (!check.ok) return fail("proof_invalid", `The proof does not hold: ${check.reason}.`);
  const state = await chainCall(() => ctx.chain.state(t.kind, t.address));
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
  const used = toHex(sha256(utf8(`books|${message}|${signer}`)));
  const fresh = await ctx.store.useWebhookProof(
    used,
    ctx.now(),
    draft.at + ctx.lim.webhookProofSkewSeconds + 1,
  );
  if (!fresh) {
    return fail("proof_invalid", "This proof was already used. Sign again with the current time.");
  }
}

async function registered(ctx: PoolContext, address: string): Promise<BookState> {
  booksOf(ctx);
  const t = treasuryOf(address);
  const state = await ctx.store.getBook(ctx.chain.network.name as NetworkName, t.address);
  if (!state) {
    return fail(
      "not_found",
      "The pool keeps no books for this treasury. Register it first (carried treasury register).",
    );
  }
  return state;
}

export async function bookStatus(
  ctx: PoolContext,
  req: Request,
  address: string,
): Promise<Response> {
  const s = await registered(ctx, address);
  const etag = etagOf(s.version);
  if (etagMatches(req, etag)) return notModified(etag);
  return reply(200, statusOf(ctx, s), { etag });
}

export async function movements(
  ctx: PoolContext,
  req: Request,
  address: string,
  url: URL,
): Promise<Response> {
  const s = await registered(ctx, address);
  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw === null ? BOOKS_LIMITS.movementsPerPage : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > BOOKS_LIMITS.movementsPerPage) {
    return fail("bad_request", `\`limit\` is 1 to ${BOOKS_LIMITS.movementsPerPage}.`);
  }
  const asset = url.searchParams.get("asset") ?? undefined;
  const after = url.searchParams.get("after") ?? undefined;
  const etag = `"mv-${s.version}-${toHex(sha256(utf8(`${asset ?? ""}|${after ?? ""}|${limit}`))).slice(0, 12)}"`;
  if (etagMatches(req, etag)) return notModified(etag);
  const rows = await ctx.store.movementsOf(s.registration.network, s.registration.treasury, {
    ...(asset ? { asset } : {}),
    ...(after ? { after } : {}),
    limit: limit + 1,
  });
  const items = rows.slice(0, limit);
  const page: MovementPage = {
    items,
    ...(rows.length > limit ? { next: items[items.length - 1]?.id as string } : {}),
  };
  return reply(200, page, { etag });
}

/** The statement, with the chain balance read at the moment of the request and shown with its ledger. */
export async function statement(
  ctx: PoolContext,
  req: Request,
  address: string,
): Promise<Response> {
  const books = booksOf(ctx);
  const s = await registered(ctx, address);
  const key = `${s.registration.network}:${s.registration.treasury}`;
  const cached = ctx.statements.get(key);
  let body: string;
  if (cached && ctx.now() - cached.at < ctx.lim.statementCacheSeconds) {
    body = cached.body;
  } else {
    const built = await chainCall(() =>
      bookStatement(books.env, ctx.store, s.registration.network, s.registration.treasury),
    );
    if (!built) return fail("not_found", "The pool keeps no books for this treasury.");
    body = canonicalJson(built.statement);
    ctx.statements.set(key, { at: ctx.now(), body });
    if (ctx.statements.size > 200) {
      const oldest = ctx.statements.keys().next().value;
      if (oldest !== undefined) ctx.statements.delete(oldest);
    }
  }
  const etag = `"st-${toHex(sha256(utf8(body))).slice(0, 16)}"`;
  if (etagMatches(req, etag)) return notModified(etag);
  return new Response(body, {
    status: 200,
    headers: { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8", etag },
  });
}

export { PoolError };
