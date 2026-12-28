import type { PasskeyOrigins } from "../accounts/approvals.js";
import type { Statement } from "../books/statement.js";
import type { MovementJson } from "../books/types.js";
import {
  createRpc,
  type NetworkConfig,
  type NetworkName,
  networkByName,
  rpcRetryWaitMs,
} from "../network.js";
import {
  type ApprovalSession,
  type ChunkRecord,
  isSmartChunk,
  type ProposalStatus,
} from "../proposals/model.js";
import { BEHIND_WAIT_MS } from "../read-after-write.js";
import { createHorizon } from "../testnet.js";
import { type ChunkConfirmation, confirmChunk } from "./confirm.js";
import { verifyPoolProposal } from "./verify.js";
import {
  type ActionProof,
  BOOKS_LIMITS,
  type BookRegisterRequest,
  type BookStatus,
  type CreateRequest,
  type ExecutionResult,
  POOL_ERROR_STATUS,
  PoolError,
  type PoolErrorCode,
  type PoolEvents,
  type PoolHealth,
  type PoolList,
  type PoolListItem,
  type PoolProposal,
  PoolTampered,
  PROPOSAL_ID_PATTERN,
  type ProposalDraft,
  type ProposerProof,
  READ_TOKEN_PATTERN,
  READ_TOKENS_PER_REQUEST,
  type ReadAccessChange,
  type ReadTokenIssued,
  type ReadTokenIssueRequest,
  type ReadTokenList,
  type UnverifiedChunk,
  type WebhookList,
  type WebhookRegistered,
  type WebhookRegisterRequest,
  type WebhookRemoveRequest,
} from "./wire.js";

export interface PoolClientOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  /**
   * How a chunk the pool calls executed is checked against the chain. A payment the chain does not
   * show (a classic transaction, or a smart one inside the RPC's window of about seven days) is
   * refused as tampered. A smart payment older than the window cannot be looked up, and one whose
   * lookup failed on the network cannot be judged: both are returned as `unverified`, never as
   * confirmed. On by default, using the public endpoints of the
   * proposal's own network. Pass a ChainCheck to use other endpoints, or false to skip the check
   * (offline tools and tests); then the pool's word is taken for that one fact, and everything else
   * is still verified from the data itself.
   */
  readonly chain?: ChainCheck | false;
  /**
   * The sites passkey approvals are accepted from. With it, every approval the pool sends is also
   * checked for the site it was made on, the same check the pool makes on the way in.
   */
  readonly passkey?: PasskeyOrigins;
  /**
   * The read tokens to send with a read: given the treasury the request is about (undefined when it
   * is not known, as for a proposal read by its id), the tokens this pool issued that the caller
   * holds. They go in one `Authorization: Bearer` value, at most READ_TOKENS_PER_REQUEST of them.
   */
  readonly readTokens?: (treasury: string | undefined) => readonly string[];
  /** How long one request may take, in milliseconds, answer included. Default `POOL_TIMEOUT_MS` (about 60 seconds). */
  readonly timeoutMs?: number;
  /** The most bytes of one answer that are read. Default 16 MiB. */
  readonly maxResponseBytes?: number;
}

/** The pause before the pool's one repeat of a read of the chain that failed in a way worth repeating. */
export const POOL_RETRY_PAUSE_MS = 600;

/**
 * Room on top of the pool's waits for the calls themselves, which answer in about two seconds when
 * the node is well (a whole read of a treasury's state took 1.6 to 2.0 seconds when measured) and
 * a few times that when it is not.
 */
export const POOL_WINDOW_MARGIN_MS = 15_000;

/**
 * The longest a pool request waits on purpose, from the pool's own constants: a read of the chain
 * that waits for a node that is behind (the pauses of `BEHIND_PAUSES_MS`, 25,750 ms), then fails
 * in a way worth repeating and is asked again with growing waits (`rpcRetryWaitMs`, 18,600 ms), and
 * the pool's own repeat after `POOL_RETRY_PAUSE_MS` (600 ms): 44,950 ms. Only the waits are counted;
 * the calls themselves are covered by `POOL_WINDOW_MARGIN_MS`.
 */
export const poolWorstCaseMs = (): number =>
  BEHIND_WAIT_MS + rpcRetryWaitMs() + POOL_RETRY_PAUSE_MS;

/**
 * How long one request to a pool may take before the client gives up: the pool's worst case and the
 * margin, 59,950 ms. A pool that waits for a node that is behind answers later than a shorter
 * window, and the creation page would report a proposal it could have posted as unreachable.
 */
export const POOL_TIMEOUT_MS = poolWorstCaseMs() + POOL_WINDOW_MARGIN_MS;
/** The most a client reads from one answer, so a pool cannot make it buffer without end. */
export const POOL_RESPONSE_BYTES = 16 * 1024 * 1024;

/** How a client reads the chain to check an executed chunk. */
export interface ChainCheck {
  readonly network: NetworkConfig;
  readonly readers: Parameters<typeof confirmChunk>[0];
}

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The most proposals `listAll` reads; a treasury with more is cut and told so. */
export const MAX_LISTED = 1000;

/**
 * A client for the pool API that verifies everything it receives (verifyPoolProposal) and refuses
 * tampered data with a plain message. It holds no key; signing happens elsewhere.
 */
export class PoolClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly chain: ChainCheck | false | undefined;
  private readonly passkey: PasskeyOrigins | undefined;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly readTokens: PoolClientOptions["readTokens"];
  private readonly defaults = new Map<string, ChainCheck>();
  /** Highest version seen per proposal: a pool that goes backwards is refused. */
  private readonly seen = new Map<string, number>();
  /** Executed chunks already checked against the chain, by proposal id, chunk and transaction. */
  private readonly checked = new Set<string>();

  constructor(opts: PoolClientOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.chain = opts.chain;
    this.passkey = opts.passkey;
    this.timeoutMs = opts.timeoutMs ?? POOL_TIMEOUT_MS;
    this.readTokens = opts.readTokens;
    this.maxBytes = opts.maxResponseBytes ?? POOL_RESPONSE_BYTES;
  }

  /**
   * The read tokens for a request: with a read (and a book registration, whose answer for a kept
   * book is a read, and a post about a proposal, which the pool answers only to a reader of its
   * treasury), the tokens held for the treasury it names, or all of them when it names none.
   * Never on the health route.
   */
  private authFor(path: string, init: RequestInit): Record<string, string> {
    if (!this.readTokens || path.startsWith("/v1/health")) return {};
    const method = init.method ?? "GET";
    // A proposal posted again, and an approval, an execution record, a cancel or a withdrawal of a
    // proposal, are answered only to someone who may read its treasury (to anyone else the pool
    // says no proposal has the id), so these posts carry the tokens held too. The pool reads them
    // only to decide that, never to allow a write: every write still needs its own proof.
    const carries =
      path === "/v1/treasuries" ||
      path === "/v1/proposals" ||
      /^\/v1\/proposals\/[^/?]+\/(?:approvals|executions|cancel|withdraw)$/.test(path);
    if (method !== "GET" && !(method === "POST" && carries)) return {};
    const named = /\/treasuries\/([^/?]+)\//.exec(path) ?? /[?&]treasury=([^&]+)/.exec(path);
    const tokens = this.readTokens(named?.[1]).slice(0, READ_TOKENS_PER_REQUEST);
    return tokens.length === 0 ? {} : { authorization: `Bearer ${tokens.join(",")}` };
  }

  /**
   * One request, with the client's time limit over the whole exchange and a cap on how much of the
   * answer is read. A pool that does not answer or never stops sending is reported like one that
   * cannot be reached, never waited on for the host's own much longer limits.
   */
  private async exchange(
    path: string,
    init: RequestInit,
  ): Promise<{ status: number; ok: boolean; etag: string | undefined; text: string }> {
    try {
      const res = await this.doFetch(`${this.base}${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          ...this.authFor(path, init),
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const etag = res.headers.get("etag") ?? undefined;
      if (res.status === 304) return { status: 304, ok: true, etag, text: "" };
      return { status: res.status, ok: res.ok, etag, text: await this.readCapped(res) };
    } catch (e) {
      if (e instanceof PoolTampered) throw e;
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new PoolError(
        "chain_unavailable",
        `The pool at ${this.base} cannot be reached (${
          timedOut
            ? `no complete answer within ${Math.round(this.timeoutMs / 1000)} seconds`
            : e instanceof Error
              ? e.message
              : String(e)
        }). Your proposal can still be exported to a file and imported elsewhere.`,
      );
    }
  }

  /** The body as text, stopping with an error as soon as it is larger than the cap. */
  private async readCapped(res: Response): Promise<string> {
    const tooLarge = (): PoolTampered =>
      new PoolTampered(
        `The pool's answer is larger than ${Math.round(this.maxBytes / (1024 * 1024))} MiB, so it was not read.`,
      );
    if (Number(res.headers.get("content-length") ?? 0) > this.maxBytes) {
      await res.body?.cancel();
      throw tooLarge();
    }
    if (!res.body) return "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > this.maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
  }

  /** Verify an answer, then refuse a version older than one already seen, and check executed chunks on the chain. */
  private async accept(json: unknown, expect: Parameters<typeof verifyPoolProposal>[1]) {
    const view = await verifyPoolProposal(json, {
      ...expect,
      ...(this.passkey ? { passkey: this.passkey } : {}),
    });
    const id = view.proposal.id;
    const before = this.seen.get(id) ?? 0;
    if (view.version < before) {
      throw new PoolTampered(
        `The pool sent version ${view.version} of this proposal after version ${before}. It went backwards, so it was refused.`,
      );
    }
    // Whatever a pool says about unchecked chunks is dropped: only this client's own reading counts.
    const { unverified: _ignored, ...own } = view;
    const unverified =
      this.chain === false
        ? []
        : await this.checkExecuted(view.proposal.chunks, id, view.proposal.network);
    if (this.seen.size > 500) this.seen.clear();
    this.seen.set(id, view.version);
    return unverified.length > 0 ? { ...own, unverified } : own;
  }

  /**
   * Every chunk the pool calls executed must be shown by the chain. A transaction the chain does not
   * know is tampering (classic history is complete; a smart transaction counts as unknown only when
   * it is newer than what the RPC keeps). What cannot be looked up, a smart transaction older than
   * the RPC's memory or a network that cannot be read, is returned as unverified and never counted
   * as confirmed.
   */
  private async checkExecuted(
    chunks: readonly ChunkRecord[],
    id: string,
    network: NetworkName,
  ): Promise<UnverifiedChunk[]> {
    const unverified: UnverifiedChunk[] = [];
    if (!chunks.some((c) => c.state === "executed" && c.txHash)) return unverified;
    let chain = this.chain || undefined;
    if (!chain) {
      chain = this.defaults.get(network);
      if (!chain) {
        const config = networkByName(network);
        chain = {
          network: config,
          readers: { rpc: createRpc(config), horizon: createHorizon(config) },
        };
        this.defaults.set(network, chain);
      }
    }
    for (const c of chunks) {
      if (c.state !== "executed" || !c.txHash) continue;
      const key = `${id}:${c.index}:${c.txHash}`;
      if (this.checked.has(key)) continue;
      let conf: ChunkConfirmation;
      try {
        conf = await confirmChunk(chain.readers, chain.network, c, c.txHash);
      } catch {
        unverified.push({
          chunk: c.index,
          reason: "The network could not be read, so this payment was not checked.",
        });
        continue;
      }
      if (conf.state === "failed" || conf.state === "mismatch") {
        throw new PoolTampered(
          `The pool says chunk ${c.index + 1} was paid, but the network does not show that (${conf.reason}).`,
        );
      }
      if (conf.state === "pending") {
        const outsideWindow =
          isSmartChunk(c.signable) &&
          c.ledger !== undefined &&
          conf.oldestLedger !== undefined &&
          c.ledger < conf.oldestLedger;
        if (!outsideWindow) {
          throw new PoolTampered(
            `The pool says chunk ${c.index + 1} was paid, but the network has no such transaction. A node that is a few seconds behind can cause this: ask again, and treat it as not paid until the network shows it.`,
          );
        }
        unverified.push({
          chunk: c.index,
          reason:
            "Unverified: this payment is older than what the Soroban RPC keeps, so the network cannot be asked about it.",
        });
        continue;
      }
      if (this.checked.size > 2000) this.checked.clear();
      this.checked.add(key);
    }
    return unverified;
  }

  private async call(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown; etag?: string }> {
    const res = await this.exchange(path, {
      method,
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.status === 304)
      return { status: 304, json: undefined, ...(res.etag ? { etag: res.etag } : {}) };
    let json: unknown;
    try {
      json = JSON.parse(res.text);
    } catch {
      throw new PoolError(
        "bad_request",
        `The pool answered with something that is not JSON (HTTP ${res.status}).`,
      );
    }
    if (!res.ok) {
      const e = isRecord(json) && isRecord(json.error) ? json.error : undefined;
      const code =
        typeof e?.code === "string" && e.code in POOL_ERROR_STATUS
          ? (e.code as PoolErrorCode)
          : "bad_request";
      throw new PoolError(
        code,
        typeof e?.message === "string"
          ? e.message
          : `The pool refused the request (HTTP ${res.status}).`,
      );
    }
    return { status: res.status, json, ...(res.etag ? { etag: res.etag } : {}) };
  }

  async health(): Promise<PoolHealth> {
    const { json } = await this.call("GET", "/v1/health");
    if (!isRecord(json) || typeof json.ok !== "boolean") {
      throw new PoolTampered("The pool's health answer is not in the expected format");
    }
    return json as unknown as PoolHealth;
  }

  /** Create a proposal. With an approval proof, pass the creator's session too. */
  async create(
    draft: ProposalDraft,
    proof: ProposerProof,
    session?: ApprovalSession,
  ): Promise<PoolProposal> {
    const body: CreateRequest = { draft, proof, ...(session ? { session } : {}) };
    const { json } = await this.call("POST", "/v1/proposals", body);
    return this.accept(json, {
      id: draft.id,
      network: draft.network,
      treasury: draft.treasury,
    });
  }

  /** Fetch one proposal, verified. With the etag of a copy you hold, an unchanged one costs no body. */
  async get(
    id: string,
    opts: { etag?: string } = {},
  ): Promise<{ unchanged: true } | { unchanged: false; view: PoolProposal; etag?: string }> {
    if (!PROPOSAL_ID_PATTERN.test(id))
      throw new PoolError("bad_request", "A proposal id is 64 hexadecimal characters.");
    const { status, json, etag } = await this.call(
      "GET",
      `/v1/proposals/${id}`,
      undefined,
      opts.etag ? { "if-none-match": opts.etag } : {},
    );
    if (status === 304) return { unchanged: true };
    return {
      unchanged: false,
      view: await this.accept(json, { id }),
      ...(etag ? { etag } : {}),
    };
  }

  /** Like get, but always returns the verified proposal. */
  async fetch(id: string): Promise<PoolProposal> {
    const r = await this.get(id);
    if (r.unchanged)
      throw new PoolTampered("The pool answered 'unchanged' to a request that held no copy");
    return r.view;
  }

  /**
   * List a treasury's proposals. The summaries are the pool's claims: open the proposal with get
   * before acting, which verifies it.
   */
  async list(
    treasury: string,
    opts: { status?: readonly ProposalStatus[] | "open"; limit?: number; cursor?: string } = {},
  ): Promise<PoolList> {
    const q = new URLSearchParams({ treasury });
    if (opts.status) q.set("status", opts.status === "open" ? "open" : opts.status.join(","));
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.cursor) q.set("cursor", opts.cursor);
    const { json } = await this.call("GET", `/v1/proposals?${q.toString()}`);
    if (!isRecord(json) || !Array.isArray(json.items)) {
      throw new PoolTampered("The pool's list is not in the expected format");
    }
    for (const item of json.items) {
      if (
        !isRecord(item) ||
        typeof item.id !== "string" ||
        !PROPOSAL_ID_PATTERN.test(item.id) ||
        item.treasury !== treasury
      ) {
        throw new PoolTampered(
          "The pool's list holds an entry that is not one of this treasury's proposals",
        );
      }
    }
    return {
      items: json.items as unknown as PoolListItem[],
      ...(typeof json.next === "string" ? { next: json.next } : {}),
    };
  }

  /**
   * Every proposal that matches, following the pool's pages. A treasury with more than `MAX_LISTED`
   * of them is cut there and `truncated` says so, so a screen can say it shows the first ones only.
   */
  async listAll(
    treasury: string,
    opts: { status?: readonly ProposalStatus[] | "open" } = {},
  ): Promise<{ items: PoolListItem[]; truncated: boolean }> {
    const items: PoolListItem[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.list(treasury, { ...opts, ...(cursor ? { cursor } : {}) });
      items.push(...page.items);
      if (!page.next) return { items, truncated: false };
      if (items.length >= MAX_LISTED) return { items, truncated: true };
      cursor = page.next;
    }
  }

  /** Post one signer's complete session. The returned proposal is verified. */
  async postApprovals(id: string, session: ApprovalSession): Promise<PoolProposal> {
    const { json } = await this.call("POST", `/v1/proposals/${id}/approvals`, { session });
    return this.accept(json, { id });
  }

  /**
   * Tell the pool about a transaction that ran a chunk. This is a hint: the pool reads the chain
   * itself and records the chunk only if the transaction is verified as this chunk's successful
   * execution. A transaction the chain does not show yet comes back as pending: ask again later.
   */
  async recordExecution(id: string, chunk: number, txHash: string): Promise<ExecutionResult> {
    const { json } = await this.call("POST", `/v1/proposals/${id}/executions`, { chunk, txHash });
    if (!isRecord(json) || typeof json.settled !== "boolean") {
      throw new PoolTampered("The pool's execution answer is not in the expected format");
    }
    const view = await this.accept(json.view, { id });
    const state = json.state === "executed" || json.state === "failed" ? json.state : "pending";
    return {
      settled: json.settled,
      state,
      ...(typeof json.reason === "string" ? { reason: json.reason } : {}),
      view,
    };
  }

  /** Cancel a proposal in the pool (the creator or a current signer). Approvals already shared stay valid until expiry. */
  async cancel(id: string, proof: ActionProof, at: number, reason?: string): Promise<PoolProposal> {
    const { json } = await this.call("POST", `/v1/proposals/${id}/cancel`, {
      proof,
      at,
      ...(reason === undefined ? {} : { reason }),
    });
    return this.accept(json, { id });
  }

  /** Remove one's own approval from the pool. A copy someone already took can still be used until expiry. */
  async withdraw(
    id: string,
    signer: string,
    proof: ActionProof,
    at: number,
  ): Promise<PoolProposal> {
    const { json } = await this.call("POST", `/v1/proposals/${id}/withdraw`, {
      signer,
      proof,
      at,
    });
    return this.accept(json, { id });
  }

  /** Register a webhook. The answer carries the signing secret, once, for the json format. */
  async registerWebhook(
    treasury: string,
    body: WebhookRegisterRequest,
  ): Promise<WebhookRegistered> {
    const { json } = await this.call("POST", `/v1/treasuries/${treasury}/webhooks`, body);
    if (!isRecord(json) || !isRecord(json.webhook)) {
      throw new PoolTampered("The pool's webhook answer is not in the expected format");
    }
    return json as unknown as WebhookRegistered;
  }

  /** The webhooks of a treasury: id, host fingerprint, format, status and last result. Never a URL. */
  async listWebhooks(treasury: string): Promise<WebhookList> {
    const { json } = await this.call("GET", `/v1/treasuries/${treasury}/webhooks`);
    if (!isRecord(json) || !Array.isArray(json.items)) {
      throw new PoolTampered("The pool's webhook list is not in the expected format");
    }
    return json as unknown as WebhookList;
  }

  /**
   * A treasury's events. With `after` (the `seq` of the last event seen), the events after it,
   * oldest first, at most `limit` (default 50, most 100): call again with the last `seq` until
   * fewer than `limit` come back. Without it, the newest `limit`, newest first.
   */
  async events(
    treasury: string,
    opts: { readonly after?: number; readonly limit?: number } = {},
  ): Promise<PoolEvents> {
    const q = new URLSearchParams();
    if (opts.after !== undefined) q.set("after", String(opts.after));
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    const query = q.toString();
    const { json } = await this.call(
      "GET",
      `/v1/treasuries/${treasury}/events${query === "" ? "" : `?${query}`}`,
    );
    if (!isRecord(json) || !Array.isArray(json.items)) {
      throw new PoolTampered("The pool's event list is not in the expected format");
    }
    return json as unknown as PoolEvents;
  }

  async removeWebhook(treasury: string, id: string, body: WebhookRemoveRequest): Promise<void> {
    await this.call("DELETE", `/v1/treasuries/${treasury}/webhooks/${id}`, body);
  }

  /** Turn private reads on (a current signer's proof). */
  async setPrivateReads(treasury: string, on: boolean, body: ReadAccessChange): Promise<void> {
    await this.call(on ? "POST" : "DELETE", `/v1/treasuries/${treasury}/private`, body);
  }

  /** Issue a read token. The answer carries the token once. */
  async issueReadToken(treasury: string, body: ReadTokenIssueRequest): Promise<ReadTokenIssued> {
    const { json } = await this.call("POST", `/v1/treasuries/${treasury}/read-tokens`, body);
    if (!isRecord(json) || typeof json.token !== "string" || !READ_TOKEN_PATTERN.test(json.token)) {
      throw new PoolTampered("The pool's read token answer is not in the expected format");
    }
    return json as unknown as ReadTokenIssued;
  }

  /** The read tokens of a treasury (no secrets). Needs a read token itself. */
  async listReadTokens(treasury: string): Promise<ReadTokenList> {
    const { json } = await this.call("GET", `/v1/treasuries/${treasury}/read-tokens`);
    if (!isRecord(json) || !Array.isArray(json.items)) {
      throw new PoolTampered("The pool's read token list is not in the expected format");
    }
    return json as unknown as ReadTokenList;
  }

  async revokeReadToken(treasury: string, id: string, body: ReadAccessChange): Promise<void> {
    await this.call("DELETE", `/v1/treasuries/${treasury}/read-tokens/${id}`, body);
  }

  /** The treasury's Atom feed as text; 304 (unchanged) gives no text. */
  async feed(
    treasury: string,
    etag?: string,
  ): Promise<{ status: 200 | 304; text?: string; etag?: string }> {
    const res = await this.exchange(`/v1/treasuries/${treasury}/feed.atom`, {
      headers: { accept: "application/atom+xml", ...(etag ? { "if-none-match": etag } : {}) },
    });
    if (res.status === 304) return { status: 304, ...(res.etag ? { etag: res.etag } : {}) };
    if (!res.ok)
      throw new PoolError("bad_request", `The pool refused the feed request (HTTP ${res.status}).`);
    return { status: 200, text: res.text, ...(res.etag ? { etag: res.etag } : {}) };
  }

  /**
   * Ask the pool to keep a treasury's books. Open to anyone for a new treasury; a change to one it
   * keeps needs the creation transaction or a signer's proof. The answer never carries the status, new
   * book or old: `bookStatus` reads it.
   */
  async registerBook(body: BookRegisterRequest): Promise<void> {
    const { json } = await this.call("POST", "/v1/treasuries", body);
    if (!isRecord(json) || typeof json.treasury !== "string" || json.kept !== true) {
      throw new PoolTampered("The pool's books answer is not in the expected format");
    }
  }

  /** Where the pool's books of a treasury stand: position, gaps, cross-checks. */
  async bookStatus(treasury: string): Promise<BookStatus> {
    const { json } = await this.call("GET", `/v1/treasuries/${treasury}/books`);
    if (!isRecord(json) || typeof json.treasury !== "string") {
      throw new PoolTampered("The pool's books answer is not in the expected format");
    }
    return json as unknown as BookStatus;
  }

  /** Every movement the pool holds for a treasury, in order, following the pages. */
  async movements(treasury: string, asset?: string): Promise<MovementJson[]> {
    const out: MovementJson[] = [];
    let after: string | undefined;
    for (let page = 0; page < 1000; page++) {
      const q = new URLSearchParams({ limit: String(BOOKS_LIMITS.movementsPerPage) });
      if (asset) q.set("asset", asset);
      if (after) q.set("after", after);
      const { json } = await this.call("GET", `/v1/treasuries/${treasury}/movements?${q}`);
      if (!isRecord(json) || !Array.isArray(json.items)) {
        throw new PoolTampered("The pool's movements are not in the expected format");
      }
      out.push(...(json.items as MovementJson[]));
      if (typeof json.next !== "string") return out;
      after = json.next;
    }
    throw new PoolTampered("The pool's movements did not end");
  }

  /** The pool's own statement of a treasury (a convenience: the CLI also builds its own from the movements). */
  async statement(treasury: string): Promise<Statement> {
    const { json } = await this.call("GET", `/v1/treasuries/${treasury}/statement`);
    if (!isRecord(json) || !Array.isArray(json.assets)) {
      throw new PoolTampered("The pool's statement is not in the expected format");
    }
    return json as unknown as Statement;
  }

  /** The proposals that have a chunk behind this transaction. Summaries; open one with get to verify it. */
  async byTransaction(hash: string): Promise<PoolList> {
    const { json } = await this.call("GET", `/v1/transactions/${hash}`);
    if (!isRecord(json) || !Array.isArray(json.items)) {
      throw new PoolTampered("The pool's list is not in the expected format");
    }
    return { items: json.items as unknown as PoolListItem[] };
  }
}

/**
 * Poll one proposal and call back when it changes. Unchanged answers cost no body (ETag). The
 * loop backs off on errors and stops when the signal aborts. Returns when stopped.
 */
export async function watchProposal(
  client: PoolClient,
  id: string,
  opts: {
    readonly onChange: (view: PoolProposal) => void;
    readonly onError?: (e: unknown) => void;
    readonly intervalMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  let etag: string | undefined;
  let wait = opts.intervalMs ?? 4000;
  const base = wait;
  while (!opts.signal?.aborted) {
    try {
      const r = await client.get(id, etag ? { etag } : {});
      wait = base;
      if (!r.unchanged) {
        etag = r.etag;
        opts.onChange(r.view);
      }
    } catch (e) {
      opts.onError?.(e);
      wait = Math.min(wait * 2, 60_000);
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, wait);
      opts.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
  }
}

/**
 * The hook to give `setupSafeTreasury` so a new treasury is registered with a pool the moment it
 * exists, with the transaction that created it so the pool can verify the opening. Registering is
 * never worth stopping a setup for: the setup notes a failure and the treasury can be registered afterwards.
 */
export const registerOnCreation =
  (client: PoolClient) =>
  async (info: { account: string; startLedger: number; creationTx: string }): Promise<void> => {
    await client.registerBook({
      treasury: info.account,
      fromLedger: info.startLedger,
      creationTx: info.creationTx,
    });
  };
