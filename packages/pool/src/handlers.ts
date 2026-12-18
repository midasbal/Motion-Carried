import {
  type ApprovalSession,
  addApprovalSession,
  applyRevalidation,
  beginChunk,
  type CreateRequest,
  canonicalJson,
  checkProposerProof,
  type ExecutionResult,
  MAX_EXPIRY_AHEAD_LEDGERS,
  newProposal,
  OPEN_STATUSES,
  openProposal,
  POOL_LIMITS,
  PoolError,
  type PoolErrorCode,
  type PoolHealth,
  type PoolList,
  type PoolListItem,
  type PoolProposal,
  PROPOSAL_ID_PATTERN,
  PROPOSAL_STATUSES,
  type Proposal,
  type ProposalStatus,
  type ProposerProof,
  proofSigner,
  releaseChunk,
  revalidateProposal,
  settleChunk,
  sha256,
  signerAllowed,
  TransitionRefused,
  TX_HASH_PATTERN,
  toHex,
  utf8,
  verifyProposal,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import type { PoolChain } from "./chain.js";
import { RateLimiter } from "./limits.js";
import { type ListCursor, type PoolStore, StoreConflict, type StoredProposal } from "./store.js";

export interface RuntimeLimits {
  readonly writesPerIpPerMinute: number;
  readonly readsPerIpPerMinute: number;
  readonly createsPerTreasuryPerHour: number;
  readonly openPerTreasury: number;
  /** How far a draft's createdAt may differ from the pool's clock, in seconds. */
  readonly clockSkewSeconds: number;
  /** How often one proposal is checked against the chain on reads, in seconds. */
  readonly refreshSeconds: number;
}

export const DEFAULT_LIMITS: RuntimeLimits = {
  writesPerIpPerMinute: 120,
  readsPerIpPerMinute: 1200,
  createsPerTreasuryPerHour: 20,
  openPerTreasury: POOL_LIMITS.openPerTreasury,
  clockSkewSeconds: 600,
  refreshSeconds: 10,
};

export interface PoolOptions {
  readonly store: PoolStore;
  readonly chain: PoolChain;
  /** Unix seconds. */
  readonly now?: () => number;
  /** Take the client address from X-Forwarded-For (only behind a proxy you control). */
  readonly trustProxy?: boolean;
  readonly limits?: Partial<RuntimeLimits>;
  /** Finished proposals are deleted this long after their last change. */
  readonly retentionSeconds?: number;
}

export interface RequestContext {
  /** The peer address, when the transport knows it. */
  readonly ip?: string;
}

export interface Pool {
  handle(req: Request, ctx?: RequestContext): Promise<Response>;
  /** Revalidate open proposals against the chain, release stale chunks, delete old finished ones. */
  sweep(): Promise<{ checked: number; deleted: number }>;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, if-none-match",
  "access-control-expose-headers": "etag, retry-after",
  "access-control-max-age": "600",
};
const BASE_HEADERS = { ...CORS, "cache-control": "no-store", "x-content-type-options": "nosniff" };

function reply(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : canonicalJson(body), {
    status,
    headers: {
      ...BASE_HEADERS,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extra,
    },
  });
}

const fail = (code: PoolErrorCode, message: string, details?: Record<string, unknown>): never => {
  throw new PoolError(code, message, details);
};

const OPEN_FOR_APPROVALS: readonly ProposalStatus[] = OPEN_STATUSES;
const MAX_CLASSIC_LIFETIME = 60 * 24 * 3600;

export function createPool(opts: PoolOptions): Pool {
  const { store, chain } = opts;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const lim: RuntimeLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const retention = opts.retentionSeconds ?? 30 * 24 * 3600;
  const writes = new RateLimiter(lim.writesPerIpPerMinute, 60, now);
  const reads = new RateLimiter(lim.readsPerIpPerMinute, 60, now);
  const creates = new RateLimiter(lim.createsPerTreasuryPerHour, 3600, now);
  const refreshed = new Map<string, number>();

  const limited = (r: ReturnType<RateLimiter["hit"]>, what: string): void => {
    if (!r.ok) {
      throw new PoolError(
        "rate_limited",
        `Too many ${what}. Try again in ${r.retryAfter} seconds.`,
        {
          retryAfter: r.retryAfter,
        },
      );
    }
  };

  async function chainCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof PoolError) throw e;
      throw new PoolError(
        "chain_unavailable",
        "The network could not be read just now, so nothing was changed. Try again in a moment.",
        { cause: e instanceof Error ? e.message : String(e) },
      );
    }
  }

  async function body(req: Request): Promise<Json> {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > POOL_LIMITS.bodyBytes)
      fail("too_large", `A request may be at most ${POOL_LIMITS.bodyBytes} bytes.`);
    const text = await req.text();
    if (utf8(text).length > POOL_LIMITS.bodyBytes)
      fail("too_large", `A request may be at most ${POOL_LIMITS.bodyBytes} bytes.`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail("bad_request", "The request body is not valid JSON.");
    }
    if (!isRecord(parsed)) return fail("bad_request", "The request body must be a JSON object.");
    return parsed;
  }

  const view = (s: StoredProposal, ledger?: number): PoolProposal => ({
    proposal: s.proposal,
    proof: s.proof,
    version: s.version,
    serverTime: now(),
    ...(ledger === undefined ? {} : { ledger }),
  });

  const etagOf = (version: number): string => `"${version}"`;
  const matches = (req: Request, etag: string): boolean =>
    (req.headers.get("if-none-match") ?? "")
      .split(",")
      .some((t) => t.trim().replace(/^W\//, "") === etag);

  function sessionOf(v: unknown): ApprovalSession {
    if (
      !isRecord(v) ||
      typeof v.signer !== "string" ||
      v.signer.length === 0 ||
      v.signer.length > 400 ||
      !Array.isArray(v.approvals)
    ) {
      return fail("bad_request", "A session needs a signer and one approval for every chunk.");
    }
    if (
      v.approvals.length > POOL_LIMITS.chunks ||
      v.approvals.some((a) => a !== null && !isRecord(a))
    ) {
      return fail("bad_request", "A session holds one approval object for every chunk.");
    }
    return v as unknown as ApprovalSession;
  }

  /** Revalidate against live state and fold the result into the status. */
  const settleStatus = (
    p: Proposal,
    state: Parameters<typeof revalidateProposal>[1],
    t: number,
  ): Proposal => applyRevalidation(p, revalidateProposal(p, state), t);

  /** Read-modify-write with compare and swap; a lost race reloads and tries again. */
  async function mutate(
    id: string,
    fn: (s: StoredProposal) => Promise<Proposal | undefined>,
  ): Promise<StoredProposal> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const s = await store.get(id);
      if (!s) return fail("not_found", "No proposal has this id.");
      const next = await fn(s);
      if (next === undefined) return s;
      try {
        const version = await store.put(
          { proposal: next, proof: s.proof, updatedAt: now() },
          s.version,
        );
        return { ...s, proposal: next, version, updatedAt: now() };
      } catch (e) {
        if (!(e instanceof StoreConflict)) throw e;
      }
    }
    return fail("wrong_state", "The proposal is being changed by others right now. Try again.");
  }

  /** Reconcile sent chunks and revalidate approvals against the chain, at most every few seconds. */
  async function refresh(s0: StoredProposal, force = false): Promise<StoredProposal> {
    const p0 = s0.proposal;
    if (!OPEN_STATUSES.includes(p0.status)) return s0;
    const t = now();
    if (!force && t - (refreshed.get(p0.id) ?? 0) < lim.refreshSeconds) return s0;
    refreshed.set(p0.id, t);
    if (refreshed.size > 5000)
      for (const [k, v] of refreshed) if (t - v > 3600) refreshed.delete(k);
    try {
      return await mutate(p0.id, async (s) => {
        let p = s.proposal;
        const inFlight = p.chunks.filter((c) => c.state === "submitted");
        if (inFlight.length > 0) {
          for (const c of inFlight) {
            const conf = await chain.confirm(c, c.txHash ?? "");
            if (conf.state === "executed") {
              p = settleChunk(
                p,
                c.index,
                { ok: true, txHash: c.txHash ?? "", ledger: conf.ledger },
                t,
              );
            } else if (conf.state === "failed") {
              p = settleChunk(
                p,
                c.index,
                { ok: false, reason: conf.reason, ...(c.txHash ? { txHash: c.txHash } : {}) },
                t,
              );
            } else if (conf.state === "pending" && c.validUntil !== undefined && t > c.validUntil) {
              p = releaseChunk(p, c.index, t);
            }
          }
        } else if (p.status === "collecting" || p.status === "ready") {
          p = settleStatus(p, await chain.state(p.kind, p.treasury), t);
        }
        return canonicalJson(p) === canonicalJson(s.proposal) ? undefined : p;
      });
    } catch {
      return s0; // the network is out of reach; serve what is stored
    }
  }

  const toItem = (s: StoredProposal): PoolListItem => ({
    id: s.proposal.id,
    kind: s.proposal.kind,
    status: s.proposal.status,
    treasury: s.proposal.treasury,
    network: s.proposal.network,
    creator: s.proposal.creator,
    createdAt: s.proposal.createdAt,
    expiry: s.proposal.expiry,
    ...(s.proposal.label === undefined ? {} : { label: s.proposal.label }),
    chunks: s.proposal.chunks.length,
    executed: s.proposal.chunks.filter((c) => c.state === "executed").length,
    approvers: new Set(s.proposal.approvals.map((a) => a.signer)).size,
    version: s.version,
  });

  // ---------------------------------------------------------------- routes

  async function health(): Promise<Response> {
    const stats = await store.stats();
    let ledger: number | undefined;
    try {
      ledger = await chain.ledger();
    } catch {
      ledger = undefined;
    }
    const out: PoolHealth = {
      ok: true,
      network: chain.network.name,
      store: store.kind,
      ...(ledger === undefined ? {} : { ledger }),
      proposals: stats.proposals,
      open: stats.open,
      serverTime: now(),
    };
    return reply(200, out);
  }

  async function create(req: Request): Promise<Response> {
    const raw = await body(req);
    const { draft, proof, session } = raw as unknown as Partial<CreateRequest>;
    if (!isRecord(draft)) return fail("bad_request", "The request needs a draft proposal.");
    if (!isRecord(proof))
      return fail(
        "proof_required",
        "A new proposal must come with a proof that a current signer made it.",
      );
    const d = draft as unknown as CreateRequest["draft"];
    if (
      d.version !== 1 ||
      (d.kind !== "smart" && d.kind !== "classic") ||
      !Array.isArray(d.chunks)
    ) {
      return fail("bad_request", "The draft is not a version 1 proposal.");
    }
    if (d.network !== chain.network.name) {
      return fail("bad_request", `This pool serves ${chain.network.name} only.`);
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
    if (typeof d.creator !== "string" || d.creator.length === 0 || d.creator.length > 400) {
      return fail("bad_request", "The draft needs a creator.");
    }
    const t = now();
    if (!Number.isSafeInteger(d.createdAt) || Math.abs(d.createdAt - t) > lim.clockSkewSeconds) {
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
        `The proposal does not verify: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (built.id !== d.id || built.treasury !== d.treasury) {
      return fail(
        "invalid_proposal",
        "The id or treasury in the draft is not the one its contents give.",
      );
    }
    const check = checkProposerProof(built, proof as unknown as ProposerProof);
    if (!check.ok) return fail("proof_invalid", `The proof does not hold: ${check.reason}.`);
    const pr = proof as unknown as ProposerProof;
    const treasuryOk =
      d.kind === "smart"
        ? StrKey.isValidContract(built.treasury)
        : StrKey.isValidEd25519PublicKey(built.treasury);
    if (!treasuryOk)
      return fail(
        "invalid_proposal",
        "The treasury address is not valid for this kind of proposal.",
      );

    if (pr.kind === "approval") {
      // Cryptography first: the creator's own approval is checked before any network read.
      if (!isRecord(session))
        return fail(
          "proof_required",
          "An approval proof comes with the creator's approval session.",
        );
      const s = sessionOf(session);
      if (s.signer !== pr.signer)
        return fail("proof_invalid", "The session is by a different signer than the proof.");
      try {
        await addApprovalSession(openProposal(built, t), s, { now: t });
      } catch (e) {
        return fail(
          "invalid_approval",
          `The creator's approval does not verify: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    const known = await store.get(built.id);
    if (known) return reply(200, view(known), { etag: etagOf(known.version) });

    limited(creates.hit(`${built.network}:${built.treasury}`), "new proposals for this treasury");
    if ((await store.countOpen(built.network, built.treasury)) >= lim.openPerTreasury) {
      return fail(
        "wrong_state",
        `This treasury already has ${lim.openPerTreasury} open proposals. Finish or let some expire first.`,
      );
    }
    const state = await chainCall(() => chain.state(built.kind, built.treasury));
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
      if (built.expiry.value <= t + 60 || built.expiry.value > t + MAX_CLASSIC_LIFETIME) {
        return fail(
          "invalid_proposal",
          "A classic proposal must expire between a minute and 60 days from now.",
        );
      }
    }
    const signer = proofSigner(
      state,
      built.chunks.map((c) => c.signable),
      pr,
      chain.ed25519Verifiers,
    );
    if (signer === undefined) {
      return fail(
        "not_a_signer",
        "The proof is by a key that is not a current signer of this treasury, so the proposal is refused.",
      );
    }
    let p = openProposal(built, t);
    if (pr.kind === "approval") {
      if (!isRecord(session))
        return fail(
          "proof_required",
          "An approval proof comes with the creator's approval session.",
        );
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
          `The creator's approval does not verify: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    try {
      p = settleStatus(p, state, t);
    } catch {
      // A proposal that cannot be revalidated yet stays collecting.
    }
    try {
      const version = await store.put({ proposal: p, proof: pr, updatedAt: t }, null);
      return reply(
        201,
        view(
          { proposal: p, proof: pr, version, updatedAt: t },
          "ledger" in state ? state.ledger : undefined,
        ),
        { etag: etagOf(version) },
      );
    } catch (e) {
      if (!(e instanceof StoreConflict)) throw e;
      const again = await store.get(built.id);
      if (!again) throw e;
      return reply(200, view(again), { etag: etagOf(again.version) });
    }
  }

  async function getOne(req: Request, id: string): Promise<Response> {
    let s = await store.get(id);
    if (!s) return fail("not_found", "No proposal has this id.");
    s = await refresh(s);
    const etag = etagOf(s.version);
    if (matches(req, etag))
      return new Response(null, { status: 304, headers: { ...BASE_HEADERS, etag } });
    return reply(200, view(s), { etag });
  }

  async function list(req: Request, url: URL): Promise<Response> {
    const treasury = url.searchParams.get("treasury") ?? "";
    if (!StrKey.isValidContract(treasury) && !StrKey.isValidEd25519PublicKey(treasury)) {
      return fail("bad_request", "Give the treasury address to list, as ?treasury=C... or G....");
    }
    const rawStatus = url.searchParams.get("status");
    let statuses: ProposalStatus[] | undefined;
    if (rawStatus === "open") statuses = [...OPEN_STATUSES];
    else if (rawStatus) {
      statuses = rawStatus.split(",").map((x) => x.trim()) as ProposalStatus[];
      if (statuses.some((x) => !PROPOSAL_STATUSES.includes(x))) {
        return fail("bad_request", `Unknown status. Use ${PROPOSAL_STATUSES.join(", ")} or open.`);
      }
    }
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw === null ? POOL_LIMITS.listDefault : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > POOL_LIMITS.listMax) {
      return fail("bad_request", `The limit is a whole number from 1 to ${POOL_LIMITS.listMax}.`);
    }
    let cursor: ListCursor | undefined;
    const rawCursor = url.searchParams.get("cursor");
    if (rawCursor) {
      try {
        const [at, id] = atob(rawCursor.replace(/-/g, "+").replace(/_/g, "/")).split(":");
        if (!Number.isSafeInteger(Number(at)) || !id || !PROPOSAL_ID_PATTERN.test(id))
          throw new Error("bad");
        cursor = { createdAt: Number(at), id };
      } catch {
        return fail("bad_request", "The cursor is not one this pool gave out.");
      }
    }
    const page = await store.list({
      network: chain.network.name,
      treasury,
      limit,
      ...(statuses ? { statuses } : {}),
      ...(cursor ? { cursor } : {}),
    });
    const out: PoolList = {
      items: page.items.map(toItem),
      ...(page.next
        ? {
            next: btoa(`${page.next.createdAt}:${page.next.id}`)
              .replace(/\+/g, "-")
              .replace(/\//g, "_")
              .replace(/=+$/, ""),
          }
        : {}),
    };
    const etag = `"${toHex(sha256(utf8(canonicalJson(out)))).slice(0, 16)}"`;
    if (matches(req, etag))
      return new Response(null, { status: 304, headers: { ...BASE_HEADERS, etag } });
    return reply(200, out, { etag });
  }

  async function approvals(req: Request, id: string): Promise<Response> {
    const raw = await body(req);
    const session = sessionOf(raw.session);
    const first = await store.get(id);
    if (!first) return fail("not_found", "No proposal has this id.");
    const p0 = first.proposal;
    if (!OPEN_FOR_APPROVALS.includes(p0.status)) {
      return fail("wrong_state", `This proposal is ${p0.status} and takes no more approvals.`);
    }
    if (p0.chunks.some((c) => c.state === "executed")) {
      return fail(
        "wrong_state",
        "Part of this proposal has already been paid, so approvals can no longer be added.",
      );
    }
    if (
      session.approvals.length !== p0.chunks.length ||
      session.approvals.some((a) => a === null)
    ) {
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
      await addApprovalSession(p0, session, { now: now() });
    } catch (e) {
      return fail(
        "invalid_approval",
        `The approval does not verify: ${e instanceof Error ? e.message : "it is malformed"}`,
      );
    }
    const state = await chainCall(() => chain.state(p0.kind, p0.treasury));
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
    const t = now();
    const saved = await mutate(id, async (s) => {
      let p = s.proposal;
      if (!OPEN_FOR_APPROVALS.includes(p.status))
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
      if (p.chunks.every((c) => c.state === "pending")) p = settleStatus(p, state, t);
      return p;
    });
    return reply(200, view(saved, "ledger" in state ? state.ledger : undefined), {
      etag: etagOf(saved.version),
    });
  }

  async function executions(req: Request, id: string): Promise<Response> {
    const raw = await body(req);
    const index = raw.chunk;
    const hash = raw.txHash;
    if (!Number.isInteger(index) || typeof hash !== "string" || !TX_HASH_PATTERN.test(hash)) {
      return fail(
        "bad_request",
        "Give the chunk number (counting from 0) and the 64 character transaction hash.",
      );
    }
    const idx = index as number;
    const first = await store.get(id);
    if (!first) return fail("not_found", "No proposal has this id.");
    const chunk0 = first.proposal.chunks[idx];
    if (!chunk0) return fail("bad_request", `This proposal has no chunk ${idx}.`);
    if (chunk0.state === "executed") {
      if (chunk0.txHash === hash) {
        const out: ExecutionResult = { settled: true, state: "executed", view: view(first) };
        return reply(200, out, { etag: etagOf(first.version) });
      }
      return fail(
        "wrong_state",
        "A different transaction is already recorded as having paid this chunk.",
      );
    }
    const conf = await chainCall(() => chain.confirm(chunk0, hash));
    if (conf.state === "mismatch") return fail("bad_request", conf.reason);
    const t = now();
    const saved = await mutate(id, async (s) => {
      let p = s.proposal;
      const chunk = p.chunks[idx];
      if (!chunk) return fail("bad_request", `This proposal has no chunk ${idx}.`);
      // Another request (or the sweep) may have settled this chunk while the chain was being read.
      if (chunk.state === "executed") {
        if (chunk.txHash === hash) return undefined;
        return fail(
          "wrong_state",
          "A different transaction is already recorded as having paid this chunk.",
        );
      }
      try {
        if (conf.state === "pending") {
          if (chunk.state === "submitted") {
            if (chunk.txHash === hash) return undefined;
            return fail(
              "wrong_state",
              "A different transaction is already recorded for this chunk and has not settled.",
            );
          }
          return beginChunk(p, idx, { txHash: hash, at: t, validUntil: t + 600 });
        }
        if (chunk.state === "pending")
          p = beginChunk(p, idx, { txHash: hash, at: t, validUntil: t + 600 });
        return settleChunk(
          p,
          idx,
          conf.state === "executed"
            ? { ok: true, txHash: hash, ledger: conf.ledger }
            : { ok: false, reason: conf.reason, txHash: hash },
          t,
        );
      } catch (e) {
        if (e instanceof TransitionRefused) {
          return fail(
            "wrong_state",
            `${e.message}. The pool records an execution only for a proposal it holds enough approvals for; post the approvals first.`,
          );
        }
        throw e;
      }
    });
    const out: ExecutionResult = {
      settled: conf.state !== "pending",
      state:
        conf.state === "executed" ? "executed" : conf.state === "failed" ? "failed" : "pending",
      view: view(saved),
    };
    return reply(conf.state === "pending" ? 202 : 200, out, { etag: etagOf(saved.version) });
  }

  // ---------------------------------------------------------------- entry points

  async function handle(req: Request, ctx: RequestContext = {}): Promise<Response> {
    try {
      const url = new URL(req.url);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      const fwd = opts.trustProxy
        ? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
        : undefined;
      const ip = fwd || ctx.ip || "unknown";
      const write = req.method === "POST";
      limited(
        write ? writes.hit(ip) : reads.hit(ip),
        write ? "writes from this address" : "requests from this address",
      );
      const path = url.pathname.replace(/\/+$/, "");
      if (req.method === "GET" && path === "/v1/health") return await health();
      if (path === "/v1/proposals") {
        if (req.method === "POST") return await create(req);
        if (req.method === "GET") return await list(req, url);
      }
      const m = /^\/v1\/proposals\/([^/]+)(?:\/(approvals|executions))?$/.exec(path);
      if (m) {
        const id = m[1] ?? "";
        if (!PROPOSAL_ID_PATTERN.test(id))
          return fail("bad_request", "A proposal id is 64 hexadecimal characters.");
        if (!m[2] && req.method === "GET") return await getOne(req, id);
        if (m[2] === "approvals" && req.method === "POST") return await approvals(req, id);
        if (m[2] === "executions" && req.method === "POST") return await executions(req, id);
      }
      return fail("not_found", "There is nothing at this address.");
    } catch (e) {
      if (e instanceof PoolError) {
        return reply(
          e.status,
          {
            error: {
              code: e.code,
              message: e.message,
              ...(e.details ? { details: e.details } : {}),
            },
          },
          e.code === "rate_limited" ? { "retry-after": String(e.details?.retryAfter ?? 1) } : {},
        );
      }
      if (e instanceof StoreConflict) {
        return reply(409, {
          error: {
            code: "wrong_state",
            message: "The proposal changed while it was being updated. Try again.",
          },
        });
      }
      console.error("pool error:", e instanceof Error ? e.message : String(e));
      return reply(500, {
        error: {
          code: "internal",
          message: "The pool failed on its side. Nothing was changed; try again later.",
        },
      });
    }
  }

  async function sweep(): Promise<{ checked: number; deleted: number }> {
    let checked = 0;
    for (const s of await store.listOpen(500)) {
      await refresh(s, true);
      checked += 1;
    }
    writes.sweep();
    reads.sweep();
    creates.sweep();
    const deleted = await store.deleteFinishedBefore(now() - retention);
    return { checked, deleted };
  }

  return { handle, sweep };
}
