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
import { treasuryOf } from "../address.js";
import { readAccess } from "../auth.js";
import {
  chainCall,
  chainReadAllowed,
  limited,
  type PoolContext,
  stateForWrite,
} from "../context.js";
import { FIXED } from "../limits.js";
import {
  BASE_HEADERS,
  etagMatches,
  etagOf,
  fail,
  notModified,
  readBody,
  reply,
} from "../respond.js";
import { BookCapReached } from "../store.js";
import { actionProof } from "./actions.js";
import { delegateStillSigns } from "./delegate.js";

const KEPT_BOOK =
  "This treasury is already kept, and a stranger cannot change how. Give the transaction that created it (creationTx), or a proof by a current signer (proof and at).";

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

const capMessage = (e: { scope: "pool" | "registrant" | "open"; limit: number }): string =>
  e.scope === "pool"
    ? `This pool keeps books for at most ${e.limit} treasuries and is full. Idle books the chain can rebuild are released; try again later, or run your own pool.`
    : e.scope === "open"
      ? `This pool keeps at most ${e.limit} books whose creation was not shown, and they are taken. Name the transaction that created the treasury (--creation-tx) to use a place kept for those, or try again later.`
      : `One address may have at most ${e.limit} books in use at once on this pool.`;

/** A registration that says its treasury's books start within this many ledgers is of a new one. */
const JUST_MADE_LEDGERS = 120;

/** Read, and while the answer says "not there" read again after each pause; the last answer counts. */
async function untilShown<T>(
  once: () => Promise<T>,
  missing: (answer: T) => boolean,
  pausesMs: readonly number[],
): Promise<T> {
  let answer = await once();
  for (const ms of pausesMs) {
    if (!missing(answer)) break;
    await new Promise((resolve) => setTimeout(resolve, ms));
    answer = await once();
  }
  return answer;
}

/** A keyed hash of the address a request came from, to count books per address without keeping addresses. */
const registrantOf = (ctx: PoolContext, ip: string): string =>
  toHex(sha256(utf8(`${ctx.registrantSalt}|${ip}`))).slice(0, 24);

/**
 * Ask the pool to keep a treasury's books. A first registration and a book the pool already keeps
 * are answered alike, 200 without a status (see `kept`). Anyone may ask for a treasury the pool does not keep yet:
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
  // A new book also spends the pool wide budget of registrations: addresses are easy to multiply.
  if (!known)
    limited(ctx.limiters.registrationsGlobal.hit("all"), "new registrations to this pool");
  const caps = {
    pool: ctx.lim.maxTreasuries,
    perRegistrant: ctx.lim.booksPerAddress,
    activeSince: ctx.now() - ctx.idleBookSeconds,
    // A fifth of the places is kept for treasuries whose creation was shown (see BookCaps.open).
    open: ctx.lim.maxTreasuries - Math.floor(ctx.lim.maxTreasuries / 5),
  };
  if (!known) {
    // A full pool, or an address that holds its share, is refused before the chain is read for it.
    // The store checks both limits again in the transaction that inserts, which is the check that
    // cannot be raced.
    if ((await ctx.store.countBooks()) >= caps.pool) {
      return fail("too_large", capMessage({ scope: "pool", limit: caps.pool }));
    }
    if (
      (await ctx.store.countBooksBy(registrantOf(ctx, ip), caps.activeSince)) >= caps.perRegistrant
    ) {
      return fail("too_large", capMessage({ scope: "registrant", limit: caps.perRegistrant }));
    }
  }
  // A book the pool keeps, asked for again with no creation proof and no start ledger, can change
  // nothing (the start would be the latest ledger, never earlier than what is kept): it is in use
  // again, and no read of the chain is spent on it.
  if (known && draft.creationTx === undefined && fromRaw === undefined) {
    await touch(ctx, known.registration);
    return kept(t);
  }
  const latest = t.kind === "smart" ? await chainCall(() => ctx.chain.ledger()) : 0;
  // A treasury made moments ago is registered by its creator at once, and the node asked here may
  // not hold it yet: what it does not show is read again before it is refused. Reads only.
  const justMade =
    t.kind === "smart" &&
    draft.creationTx !== undefined &&
    fromRaw !== undefined &&
    latest - fromRaw <= JUST_MADE_LEDGERS;
  const read = <T>(once: () => Promise<T>, missing: (answer: T) => boolean): Promise<T> =>
    untilShown(once, missing, justMade ? ctx.newTreasuryPausesMs : []);
  let creation: number | undefined;
  if (draft.creationTx !== undefined) {
    const check = await chainCall(() =>
      read(
        () => verifyCreation(books.env, t.kind, t.address, draft.creationTx as string),
        (c) => !c.ok && c.notShown === true,
      ),
    );
    if (!check.ok) return fail("invalid_proposal", check.message);
    creation = check.ledger;
  }
  const oldest = t.kind === "smart" ? await chainCall(() => ctx.chain.oldestLedger()) : 0;
  if (t.kind === "smart" && fromRaw !== undefined && fromRaw > latest) {
    return fail("bad_request", `Ledger ${fromRaw} has not closed yet (the latest is ${latest}).`);
  }
  // The start: the creation ledger when it was shown, else what was asked, never before the RPC keeps.
  const start =
    t.kind === "classic" ? 0 : (creation ?? Math.max(oldest, Math.min(fromRaw ?? latest, latest)));

  if (!known) {
    const verdict = await chainCall(() =>
      read(
        () => books.inspect(t.address, t.kind),
        (v) => !v.ok,
      ),
    );
    if (!verdict.ok) return fail("invalid_proposal", verdict.message);
    try {
      await ctx.store.registerBook(
        {
          network,
          treasury: t.address,
          kind: t.kind,
          fromLedger: start,
          atCreation: creation !== undefined,
          ...(creation !== undefined ? { creationTx: draft.creationTx as string } : {}),
          registeredAt: ctx.now(),
          registrant: registrantOf(ctx, ip),
        },
        caps,
      );
      ctx.wake();
      return kept(t);
    } catch (e) {
      if (e instanceof BookCapReached) return fail("too_large", capMessage(e));
      throw e;
    }
  }

  // A registration that exists is in use again, whatever else this request does.
  await touch(ctx, known.registration);
  const reg = known.registration;
  const earlier = t.kind === "smart" && start < reg.fromLedger;
  const newCreation = creation !== undefined && !reg.atCreation;
  if (!earlier && !newCreation) return kept(t);
  if (creation === undefined) await requireSigner(ctx, t, draft);
  await ctx.store.reviseBook(network, t.address, {
    fromLedger: start,
    atCreation: creation !== undefined,
    ...(creation !== undefined ? { creationTx: draft.creationTx as string } : {}),
  });
  ctx.wake();
  return kept(t);
}

/**
 * The answer to every registration that is accepted, a first one and one for a book the pool already
 * keeps alike. It carries no status and no sign of whether the book was new or whether the treasury's
 * reads are private; the status comes from the (gated) books read.
 */
const kept = (t: { address: string }): Response => reply(200, { treasury: t.address, kept: true });

/** A change without a creation proof needs a proof by a current signer, good once, made just now. */
async function requireSigner(
  ctx: PoolContext,
  t: { kind: ProposalKind; address: string },
  draft: Partial<BookRegisterRequest>,
): Promise<void> {
  if (draft.proof === undefined || draft.at === undefined) {
    return fail("proof_required", KEPT_BOOK);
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

/** Note that a book is in use, so it is not released as idle; written at most once an hour per book. */
async function touch(ctx: PoolContext, reg: BookState["registration"]): Promise<void> {
  const key = `${reg.network}:${reg.treasury}`;
  if (ctx.touched.fresh(key)) return;
  ctx.touched.set(key, ctx.now());
  await ctx.store.touchBook(reg.network, reg.treasury, ctx.now(), FIXED.bookTouchSeconds);
}

/** The book of a treasury, which a read counts as using. A private treasury without a token has none, as far as the reader can tell. */
async function registered(ctx: PoolContext, req: Request, address: string): Promise<BookState> {
  booksOf(ctx);
  const t = treasuryOf(address);
  const state = (await readAccess(ctx, req).may(t.address))
    ? await ctx.store.getBook(ctx.chain.network.name as NetworkName, t.address)
    : undefined;
  if (!state) {
    return fail(
      "not_found",
      "The pool keeps no books for this treasury. Register it first (carried treasury register).",
    );
  }
  await touch(ctx, state.registration);
  return state;
}

export async function bookStatus(
  ctx: PoolContext,
  req: Request,
  address: string,
): Promise<Response> {
  const s = await registered(ctx, req, address);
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
  const s = await registered(ctx, req, address);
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

/**
 * The statement, with the chain balance read at the moment of the request and shown with its ledger.
 * Building one reads the chain, so a new build costs the address a share of its small budget for such
 * reads and the pool a share of the budget for all of them. When either is spent, or the chain cannot
 * be read, a statement built earlier is served as it is (it states the ledger its balances were read
 * at, and `age` says how old it is); only a treasury with none to serve is refused.
 */
export async function statement(
  ctx: PoolContext,
  req: Request,
  ip: string,
  address: string,
): Promise<Response> {
  const books = booksOf(ctx);
  const s = await registered(ctx, req, address);
  // Building a statement walks every movement of the book on this one process; a book past this
  // is built on the machine that asks for it, which reads the chain itself and proves the same.
  if (s.movements > ctx.lim.statementMovements) {
    return fail(
      "too_large",
      `This book holds ${s.movements} movements, more than the pool builds a statement for (${ctx.lim.statementMovements}). Build it on your own machine with \`carried books ${address} --direct\`, which reads the chain itself and proves the same.`,
    );
  }
  const key = `${s.registration.network}:${s.registration.treasury}`;
  const cached = ctx.statements.get(key);
  const age = cached ? ctx.now() - cached.at : Infinity;
  let body: string;
  let served = 0;
  if (cached && age < ctx.lim.statementCacheSeconds) {
    body = cached.body;
  } else {
    const stale = cached && age < ctx.lim.statementStaleSeconds ? cached : undefined;
    // A build already running for this book is joined, not repeated and not charged to anyone.
    const running = ctx.statementBuilds.get(key);
    // A new build also waits when as many are building as the pool allows at once.
    if (
      !running &&
      (ctx.statementBuilds.size >= ctx.lim.statementBuildsAtOnce || !chainReadAllowed(ctx, ip))
    ) {
      if (!stale) {
        return fail(
          "rate_limited",
          "Too many statements are being built right now. Try again in a minute.",
          { retryAfter: 60 },
        );
      }
      body = stale.body;
      served = ctx.now() - stale.at;
    } else {
      const build =
        running ??
        (async () => {
          const built = await chainCall(() =>
            bookStatement(books.env, ctx.store, s.registration.network, s.registration.treasury),
          );
          if (!built) return fail("not_found", "The pool keeps no books for this treasury.");
          const made = canonicalJson(built.statement);
          ctx.statements.set(key, made, ctx.now());
          return made;
        })();
      if (!running) {
        ctx.statementBuilds.set(key, build);
        const clear = (): void => {
          ctx.statementBuilds.delete(key);
        };
        build.then(clear, clear);
      }
      try {
        body = await build;
      } catch (e) {
        if (!stale || !(e instanceof PoolError) || e.code !== "chain_unavailable") throw e;
        body = stale.body;
        served = ctx.now() - stale.at;
      }
    }
  }
  const etag = `"st-${toHex(sha256(utf8(body))).slice(0, 16)}"`;
  if (etagMatches(req, etag)) return notModified(etag);
  return new Response(body, {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      "content-type": "application/json; charset=utf-8",
      etag,
      ...(served > 0 ? { age: String(served) } : {}),
    },
  });
}
