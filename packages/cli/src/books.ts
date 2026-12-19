import { readFileSync } from "node:fs";
import {
  type AuthorityEvent,
  annotateStatement,
  type BookStatus,
  collectProvenance,
  dustOnlySenders,
  exportBundle,
  jsonGet,
  jsonRpc,
  type MovementJson,
  movementFromJson,
  type Opening,
  PoolError,
  type ProposalBundle,
  type ProposalLink,
  type Provenance,
  plain,
  poisoningAttempts,
  readClassicBalances,
  readSmartBalances,
  type Statement,
  TESTNET_CONTRACTS,
  verifyCreation,
} from "@motion-carried/core";
import { type BooksEnv, bookStatement, MemoryBooks, syncBook } from "@motion-carried/indexer";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import type { Ctx } from "./context.js";
import { knownPayees } from "./payout.js";

export const BOOKS_OPTIONS = {
  direct: {
    type: "boolean",
    help: "read the chain yourself instead of the pool's stored movements (mainnet always does)",
  },
  rpc: {
    type: "string",
    value: "URL",
    help: "Soroban RPC to read a smart treasury's balance and events (default: the network's public one)",
  },
  "opening-file": {
    type: "string",
    value: "FILE",
    help: 'a stated checkpoint: JSON {"ledger": N, "balances": {"native": "base units"}}',
  },
  "from-ledger": {
    type: "number",
    value: "N",
    help: "with --direct on a smart treasury: the first ledger to read (default: the oldest the RPC keeps)",
  },
  "creation-tx": {
    type: "string",
    value: "HASH",
    help: "with --direct on a smart treasury: the transaction that created it; it is read from the chain and checked, and the books open at zero from its ledger",
  },
  "no-approvers": {
    type: "boolean",
    help: "skip looking up who approved each payment (faster)",
  },
} as const;

type Opts = Record<string, string | number | boolean | string[] | undefined>;

export function treasuryAddress(v: string | undefined): string {
  if (!v || !(StrKey.isValidContract(v) || StrKey.isValidEd25519PublicKey(v))) {
    throw new UsageError("Give the treasury address (a C or G address).");
  }
  return v;
}

/** A stated checkpoint from a file: a ledger and the balances in base units; an asset not listed was zero. */
function readCheckpoint(path: string): Opening {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UsageError(
      `The checkpoint file could not be read as JSON (${e instanceof Error ? e.message : String(e)}).`,
    );
  }
  return parseCheckpoint(raw);
}

export function parseCheckpoint(raw: unknown): Opening {
  const o = raw as { ledger?: unknown; balances?: unknown };
  if (
    !o ||
    typeof o.ledger !== "number" ||
    !Number.isInteger(o.ledger) ||
    o.ledger < 1 ||
    !o.balances ||
    typeof o.balances !== "object"
  ) {
    throw new UsageError(
      'A checkpoint is {"ledger": N, "balances": {"native": "100000000", "USD:GISSUER...": "5"}} with balances in base units (1 XLM is 10000000).',
    );
  }
  const balances: Record<string, string> = {};
  for (const [asset, v] of Object.entries(o.balances as Record<string, unknown>)) {
    if (typeof v !== "string" || !/^-?\d+$/.test(v) || BigInt(v) < 0n) {
      throw new UsageError(
        `The checkpoint balance for ${asset} must be a whole number of base units written as a string.`,
      );
    }
    balances[asset] = v;
  }
  return { ledger: o.ledger, balances, kind: "stated" };
}

export interface LoadedBooks {
  readonly statement: Statement;
  /** Where the movements came from, in words. */
  readonly source: string;
  readonly provenance: readonly Provenance[];
  readonly links: ReadonlyMap<string, ProposalLink>;
  readonly status?: BookStatus;
  readonly authority: readonly AuthorityEvent[];
}

const SECOND_RPC: Record<string, string> = {
  testnet: "https://soroban-rpc.testnet.stellar.gateway.fm",
};

export function booksEnv(ctx: Ctx, o: Opts): BooksEnv {
  const url = (o.rpc as string | undefined) ?? ctx.network.rpcUrl;
  const second = o.rpc ? undefined : SECOND_RPC[ctx.network.name];
  return {
    network: ctx.network,
    horizon: jsonGet(ctx.network.horizonUrl),
    ...(url ? { rpc: jsonRpc(url) } : {}),
    ...(second && second !== url ? { rpc2: jsonRpc(second) } : {}),
    now: ctx.now,
  };
}

const verifiersOf = (ctx: Ctx) =>
  ctx.network.name === "testnet"
    ? {
        ed25519: [TESTNET_CONTRACTS.ed25519Verifier],
        webauthn: [TESTNET_CONTRACTS.webauthnVerifier],
      }
    : { ed25519: [], webauthn: [] };

/**
 * Build the statement of a treasury, proved against the chain from this computer. With a pool, the
 * pool's stored movements are the starting point and the proof is redone here against the chain;
 * without one (mainnet, or --direct) the chain is read from the start. Approvers and proposal links
 * are added last.
 */
export async function loadBooks(ctx: Ctx, treasury: string, o: Opts): Promise<LoadedBooks> {
  const smart = StrKey.isValidContract(treasury);
  const env = booksEnv(ctx, o);
  const checkpoint = o["opening-file"] ? readCheckpoint(o["opening-file"] as string) : undefined;
  const store = new MemoryBooks();
  const network = ctx.network.name;
  const usePool = !ctx.offline && o.direct !== true && network === "testnet";
  let status: BookStatus | undefined;
  let source: string;
  let authority: readonly AuthorityEvent[] = [];
  if (smart && !env.rpc) {
    throw new UsageError("Reading a smart treasury needs a Soroban RPC: give --rpc URL.");
  }
  if (usePool) {
    const client = ctx.client(false);
    try {
      status = await client.bookStatus(treasury);
    } catch (e) {
      if (e instanceof PoolError && e.code === "not_found") {
        throw new UsageError(
          `The pool keeps no books for this treasury yet. Ask it to with: carried treasury register ${treasury}${smart ? " (add --creation-tx HASH if it was just created, so its opening can be verified)" : ""}`,
        );
      }
      throw e;
    }
    const movements: MovementJson[] = await client.movements(treasury);
    for (const m of movements) movementFromJson(m); // refuses anything malformed
    const { state } = await store.registerBook({
      network,
      treasury,
      kind: status.kind,
      fromLedger: status.fromLedger,
      atCreation: status.atCreation,
      ...(status.creationTx ? { creationTx: status.creationTx } : {}),
      registeredAt: status.registeredAt,
    });
    await store.applySync(network, treasury, {
      movements,
      throughLedger: status.throughLedger,
      gaps: status.gaps,
      authority: status.authority as AuthorityEvent[],
      unknownEffects: status.unknownEffects,
      ...(status.startsAtCreation === undefined
        ? {}
        : { startsAtCreation: status.startsAtCreation }),
      crossChecks: status.crossChecks,
      now: state.lastSyncAt,
    });
    source = `the pool at ${ctx.poolUrl()}, which has read the chain through ledger ${status.throughLedger} (its own cross-checks are in the notes)`;
  } else {
    let fromLedger = 0;
    let verifiedCreation: { tx: string; ledger: number } | undefined;
    if (smart) {
      const rpc = env.rpc as NonNullable<typeof env.rpc>;
      const health = await rpc.call<{ oldestLedger: number }>("getHealth");
      const tx = o["creation-tx"] as string | undefined;
      if (tx) {
        // The opening is never taken on word: the creation is read from the chain and checked.
        const check = await verifyCreation(env, "smart", treasury, tx);
        if (!check.ok) throw new UsageError(check.message);
        verifiedCreation = { tx, ledger: check.ledger };
      }
      fromLedger = Math.max(
        health.oldestLedger,
        verifiedCreation?.ledger ??
          (o["from-ledger"] as number | undefined) ??
          (checkpoint ? checkpoint.ledger + 1 : health.oldestLedger),
      );
      if (verifiedCreation) fromLedger = verifiedCreation.ledger;
    }
    const { state } = await store.registerBook({
      network,
      treasury,
      kind: smart ? "smart" : "classic",
      fromLedger,
      atCreation: verifiedCreation !== undefined,
      ...(verifiedCreation ? { creationTx: verifiedCreation.tx } : {}),
      registeredAt: ctx.now(),
    });
    const synced = await syncBook(env, store, state);
    if (synced.lastError)
      throw new Error(`The chain could not be read: ${plain(synced.lastError)}`);
    source = `the chain directly (${smart ? (env.rpc?.url ?? "") : env.horizon.url})`;
  }
  const built = await bookStatement(env, store, network, treasury, {
    ...(checkpoint ? { checkpoint } : {}),
    // A smart treasury's books are caught up from the pool's last ledger to now, here, so the proof is
    // made at the ledger the balance was read at. A classic one reads a balance that says when it last changed.
    sync: !(usePool && !smart),
  });
  if (!built) throw new Error("The books could not be built.");
  authority = built.state.authority;
  let statement = built.statement;
  statement = { ...statement, notes: [...statement.notes, `Movements were read from ${source}.`] };

  let provenance: readonly Provenance[] = [];
  const extra: string[] = [];
  if (status?.lastError)
    extra.push(`The pool's last read of the chain failed: ${status.lastError}`);
  if (o["no-approvers"] !== true && !ctx.offline) {
    try {
      const got = await collectProvenance(
        { horizon: env.horizon, passphrase: ctx.network.passphrase, verifiers: verifiersOf(ctx) },
        statement,
        authority,
      );
      provenance = got.provenance;
      if (got.skipped.length > 0) {
        extra.push(
          `Approvers were looked up for the first ${got.provenance.length} outgoing transactions; ${got.skipped.length} more were not.`,
        );
      }
    } catch (e) {
      extra.push(
        `Approvers could not be looked up (${e instanceof Error ? e.message : String(e)}).`,
      );
    }
  }
  try {
    const known = await knownPayees(ctx, treasury, smart ? "smart" : "classic");
    for (const x of poisoningAttempts(dustOnlySenders(statement), known)) {
      extra.push(
        `Possible address poisoning: ${x.sender} only ever sent dust and starts and ends like ${x.imitates}, which this treasury has paid. Never copy an address from the history.`,
      );
    }
  } catch {
    // The look-alike comparison is extra; the statement does not depend on it.
  }
  const { links, lookedUp } = await linkProposals(ctx, statement, usePool || network === "testnet");
  statement = annotateStatement(statement, provenance, links, lookedUp);
  if (!lookedUp) {
    extra.push(
      "The pool could not be asked which payments came from proposals, so none is called outside Motion Carried here.",
    );
  }
  for (const p of provenance) {
    if (p.kind === "unrecognized" || p.notes.length > 0) {
      extra.push(`Transaction ${p.txHash.slice(0, 12)}: ${p.notes.join(" ")}`.trim());
    }
  }
  if (extra.length > 0) statement = { ...statement, notes: [...statement.notes, ...extra] };
  return { statement, source, provenance, links, ...(status ? { status } : {}), authority };
}

/** The hash of the transaction inside a fee-bump, as Horizon reports it; undefined for an ordinary transaction or when it cannot be read. */
async function innerHashOf(ctx: Ctx, hash: string): Promise<string | undefined> {
  try {
    const tx = (await ctx.horizon().transactions().transaction(hash).call()) as {
      inner_transaction?: { hash?: string };
    };
    return tx.inner_transaction?.hash;
  } catch {
    return undefined;
  }
}

/** Which proposals in the pool were executed by each outgoing transaction, by hash; the pool is never believed about the chain. */
export async function linkProposals(
  ctx: Ctx,
  st: Statement,
  wanted: boolean,
): Promise<{ links: Map<string, ProposalLink>; lookedUp: boolean }> {
  const links = new Map<string, ProposalLink>();
  if (!wanted || ctx.offline) return { links, lookedUp: false };
  const hashes = new Set<string>();
  for (const a of st.assets) {
    for (const l of a.lines) {
      if (BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee") hashes.add(l.movement.txHash);
    }
  }
  const client = ctx.client(false);
  const list = [...hashes];
  try {
    for (let i = 0; i < list.length; i += 5) {
      await Promise.all(
        list.slice(i, i + 5).map(async (hash) => {
          const mine = (p: { treasury: string; network: string }) =>
            p.treasury === st.treasury && p.network === st.network;
          let hit = (await client.byTransaction(hash)).items.find(mine);
          if (!hit && st.kind === "classic") {
            // A classic payout sent inside a fee-bump shows on the chain under the wrapper's hash; the proposal
            // is known by the hash of the transaction the signers approved, which Horizon names as the inner one.
            const inner = await innerHashOf(ctx, hash);
            if (inner) hit = (await client.byTransaction(inner)).items.find(mine);
          }
          if (hit) {
            links.set(hash, {
              id: hit.id,
              ...(hit.number === undefined ? {} : { number: hit.number }),
              ...(hit.label ? { label: hit.label } : {}),
            });
          }
        }),
      );
    }
  } catch {
    return { links: new Map(), lookedUp: false };
  }
  return { links, lookedUp: true };
}

/** The signed bundles of the proposals the statement links to, for the audit pack. */
export async function bundlesOf(
  ctx: Ctx,
  links: ReadonlyMap<string, ProposalLink>,
): Promise<ProposalBundle[]> {
  const ids = [...new Set([...links.values()].map((l) => l.id))];
  const out: ProposalBundle[] = [];
  const client = ctx.client(false);
  for (const id of ids) {
    const view = await client.fetch(id);
    out.push(JSON.parse(exportBundle(view, ctx.now())) as ProposalBundle);
  }
  return out;
}

/**
 * Balances read from the chain now, at one ledger, in the form `--opening-file` takes. The person
 * is stating these as the opening: the statement then proves everything after that ledger and
 * nothing before it. A smart treasury's tokens are not listed anywhere on the chain, so XLM, the
 * tokens the pool has seen it move and any `--token` are read.
 */
export async function checkpointFromChain(
  ctx: Ctx,
  treasury: string,
  o: Opts,
  tokens: readonly string[],
): Promise<Opening> {
  const env = booksEnv(ctx, o);
  if (!StrKey.isValidContract(treasury)) {
    const read = await readClassicBalances(env.horizon, treasury);
    const balances: Record<string, string> = {};
    for (const b of read.balances) if (BigInt(b.balance) > 0n) balances[b.asset] = b.balance;
    return { ledger: read.ledger, balances, kind: "stated" };
  }
  if (!env.rpc)
    throw new UsageError("Reading a smart treasury needs a Soroban RPC: give --rpc URL.");
  const assets = new Set<string>(["native"]);
  for (const t of tokens) assets.add(StrKey.isValidContract(t) ? `contract:${t}` : t);
  if (!ctx.offline && o.direct !== true && ctx.network.name === "testnet") {
    try {
      for (const m of await ctx.client(false).movements(treasury)) assets.add(m.asset);
    } catch {
      // No books in the pool: XLM and the named tokens are what can be read.
    }
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const read = await readSmartBalances(env.rpc, ctx.network.passphrase, treasury, [...assets]);
    const failed = read.balances.find((b) => b.error);
    if (failed)
      throw new Error(`The balance of ${failed.asset} could not be read: ${failed.error}`);
    const ledgers = new Set(read.balances.map((b) => b.ledger));
    if (ledgers.size === 1) {
      const balances: Record<string, string> = {};
      for (const b of read.balances) if (BigInt(b.balance) > 0n) balances[b.asset] = b.balance;
      return { ledger: [...ledgers][0] as number, balances, kind: "stated" };
    }
  }
  throw new Error("The balances were read at different ledgers each time; try again in a moment.");
}
