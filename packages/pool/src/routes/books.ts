import {
  BOOKS_LIMITS,
  type BookRegisterRequest,
  type BookStatus,
  canonicalJson,
  type MovementPage,
  type NetworkName,
  PoolError,
  type ProposalKind,
  sha256,
  toHex,
  utf8,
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

/**
 * Ask the pool to keep a treasury's books. Anyone may: it only asks the pool to read public data.
 * What stops abuse is the checks, not a secret: the address must be a real account or a smart
 * account the product knows, there is a ceiling on how many treasuries one pool keeps, and an
 * address may only add so many per hour. The earliest start the pool is ever given stands.
 */
export async function registerBook(ctx: PoolContext, req: Request, ip: string): Promise<Response> {
  const books = booksOf(ctx);
  const body = await readBody(req);
  const draft = body as unknown as Partial<BookRegisterRequest>;
  if (typeof draft.treasury !== "string") return fail("bad_request", "Give the treasury address.");
  const t = treasuryOf(draft.treasury);
  const network = ctx.chain.network.name;
  const known = await ctx.store.getBook(network, t.address);
  const fromRaw = draft.fromLedger;
  if (fromRaw !== undefined && (!Number.isInteger(fromRaw) || fromRaw < 0 || fromRaw > 2 ** 31)) {
    return fail("bad_request", "`fromLedger` is a whole ledger number.");
  }
  if (draft.atCreation !== undefined && typeof draft.atCreation !== "boolean") {
    return fail("bad_request", "`atCreation` is true or false.");
  }
  if (!known) {
    limited(ctx.limiters.registrations.hit(ip), "registrations from this address");
    if ((await ctx.store.countBooks()) >= ctx.lim.maxTreasuries) {
      return fail(
        "too_large",
        `This pool keeps books for at most ${ctx.lim.maxTreasuries} treasuries and is full.`,
      );
    }
    const verdict = await chainCall(() => books.inspect(t.address, t.kind));
    if (!verdict.ok) return fail("invalid_proposal", verdict.message);
  }
  let fromLedger = 0;
  if (t.kind === "smart") {
    const latest = await chainCall(() => ctx.chain.ledger());
    fromLedger = fromRaw ?? latest;
    if (fromLedger > latest)
      return fail(
        "bad_request",
        `Ledger ${fromLedger} has not closed yet (the latest is ${latest}).`,
      );
  }
  const { state, created } = await ctx.store.registerBook({
    network,
    treasury: t.address,
    kind: t.kind,
    fromLedger,
    atCreation: t.kind === "smart" && draft.atCreation === true,
    registeredAt: ctx.now(),
  });
  ctx.wake();
  return reply(created ? 201 : 200, statusOf(ctx, state), { etag: etagOf(state.version) });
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
