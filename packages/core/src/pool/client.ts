import type { ApprovalSession, ProposalStatus } from "../proposals/model.js";
import { verifyPoolProposal } from "./verify.js";
import {
  type CreateRequest,
  type ExecutionResult,
  POOL_ERROR_STATUS,
  PoolError,
  type PoolErrorCode,
  type PoolHealth,
  type PoolList,
  type PoolListItem,
  type PoolProposal,
  PoolTampered,
  PROPOSAL_ID_PATTERN,
  type ProposalDraft,
  type ProposerProof,
} from "./wire.js";

export interface PoolClientOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
}

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A client for the pool API that verifies everything it receives (verifyPoolProposal) and refuses
 * tampered data with a plain message. It holds no key; signing happens elsewhere.
 */
export class PoolClient {
  private readonly base: string;
  private readonly doFetch: typeof fetch;

  constructor(opts: PoolClientOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: unknown; etag?: string }> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new PoolError(
        "chain_unavailable",
        `The pool at ${this.base} cannot be reached (${e instanceof Error ? e.message : String(e)}). Your proposal can still be exported to a file and imported elsewhere.`,
      );
    }
    const etag = res.headers.get("etag") ?? undefined;
    if (res.status === 304) return { status: 304, json: undefined, ...(etag ? { etag } : {}) };
    let json: unknown;
    try {
      json = await res.json();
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
    return { status: res.status, json, ...(etag ? { etag } : {}) };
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
    return verifyPoolProposal(json, {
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
      view: await verifyPoolProposal(json, { id }),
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

  /** Post one signer's complete session. The returned proposal is verified. */
  async postApprovals(id: string, session: ApprovalSession): Promise<PoolProposal> {
    const { json } = await this.call("POST", `/v1/proposals/${id}/approvals`, { session });
    return verifyPoolProposal(json, { id });
  }

  /** Tell the pool a chunk was sent. The pool checks the chain itself before recording anything. */
  async recordExecution(id: string, chunk: number, txHash: string): Promise<ExecutionResult> {
    const { json } = await this.call("POST", `/v1/proposals/${id}/executions`, { chunk, txHash });
    if (!isRecord(json) || typeof json.settled !== "boolean") {
      throw new PoolTampered("The pool's execution answer is not in the expected format");
    }
    const view = await verifyPoolProposal(json.view, { id });
    const state = json.state === "executed" || json.state === "failed" ? json.state : "pending";
    return { settled: json.settled, state, view };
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
