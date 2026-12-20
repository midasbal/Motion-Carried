import { readFileSync } from "node:fs";
import {
  type AuthorityEvent,
  annotateStatement,
  assertServesNetwork,
  type BookStatus,
  classicStartsAtCreation,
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
import {
  type BooksEnv,
  bookStatement,
  MemoryBooks,
  syncUntilCaughtUp,
} from "@motion-carried/indexer";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import type { Ctx } from "./context.js";
import { knownPayees } from "./payout.js";
import { privateReadsHint } from "./private-hint.js";

/** How long a read of the chain from this computer may take before it stops and says how far it got. */
const DEFAULT_READ_SECONDS = 120;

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
  timeout: {
    type: "number",
    value: "SECONDS",
    help: `when the chain is read from here: the longest to read before stopping and saying how far it got (default ${DEFAULT_READ_SECONDS})`,
  },
} as const;

type Opts = Record<string, string | number | boolean | string[] | undefined>;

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

/**
 * What the books read through. An RPC named with --rpc is the person's own choice, so it is asked
 * which network it serves first and refused when that is not the one in use: a testnet node
 * answering a mainnet question would put the wrong chain's movements under the right name.
 */
export async function booksEnv(ctx: Ctx, o: Opts): Promise<BooksEnv> {
  const url = (o.rpc as string | undefined) ?? ctx.network.rpcUrl;
  const second = o.rpc ? undefined : SECOND_RPC[ctx.network.name];
  const rpc = url ? jsonRpc(url) : undefined;
  if (rpc && o.rpc) {
    await assertServesNetwork(
      { getNetwork: () => rpc.call<{ passphrase: string }>("getNetwork") },
      ctx.network,
    );
  }
  return {
    network: ctx.network,
    horizon: jsonGet(ctx.network.horizonUrl),
    ...(rpc ? { rpc } : {}),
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

/** The time limit of a read from this computer, in seconds. */
function readSeconds(o: Opts): number {
  const given = o.timeout as number | undefined;
  if (given !== undefined && !(given > 0)) {
    throw new UsageError("--timeout is a number of seconds above zero.");
  }
  return given ?? DEFAULT_READ_SECONDS;
}

/** Where a book was opened, and what of its opening was not shown from the chain here. */
interface Opened {
  /** Where the movements came from, in words. */
  readonly source: string;
  readonly status?: BookStatus;
  /** Sentences the statement must carry about what rests on the pool's word. */
  readonly notes: readonly string[];
  /** The opening at creation is the pool's word: the chain here could not show it. */
  readonly openingFromPool: boolean;
  /** The read stopped before the chain's latest ledger. */
  readonly stoppedAt?: { readonly through: number; readonly chain: number };
}

/**
 * Open the pool's books of a treasury here. The pool supplies the movements it stored and where its
 * reading stopped; what the books open at is checked against the chain first (a smart treasury's
 * creation transaction is read again, a classic account's first effect is read), and whatever
 * cannot be checked is kept as the pool's word and labelled so. The proof is made here afterwards.
 */
async function openFromPool(
  ctx: Ctx,
  env: BooksEnv,
  store: MemoryBooks,
  treasury: string,
  smart: boolean,
): Promise<Opened> {
  const client = ctx.client(false);
  let status: BookStatus;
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
  const notes: string[] = [];
  let atCreation = false;
  let openingFromPool = false;
  let startsAtCreation: boolean | undefined;
  if (smart) {
    if (status.atCreation && status.creationTx) {
      const shown = await verifyCreation(env, "smart", treasury, status.creationTx);
      if (shown.ok && shown.ledger === status.fromLedger) atCreation = true;
      else if (!shown.ok && shown.notShown) {
        // The RPC keeps about a week: an older creation cannot be shown again, only reported.
        atCreation = true;
        openingFromPool = true;
        notes.push(
          `The opening at creation is stated by the pool: its creation transaction (${status.creationTx.slice(0, 12)}...) is no longer on the RPC, so it could not be read again here.`,
        );
      } else {
        notes.push(
          `The pool says this treasury opens at its creation, but its creation transaction does not show that (${shown.ok ? `it closed in ledger ${shown.ledger}, not ${status.fromLedger}` : shown.message}). The opening is treated as not known.`,
        );
      }
    } else if (status.atCreation) {
      notes.push(
        "The pool says this treasury opens at its creation but names no creation transaction. The opening is treated as not known.",
      );
    }
  } else if (status.atCreation || status.startsAtCreation === true) {
    startsAtCreation = await classicStartsAtCreation(env.horizon, treasury);
    atCreation = startsAtCreation;
    if (!startsAtCreation) {
      notes.push(
        "The pool says this account's history begins with its creation, but its first effect on Horizon is not the creation. The opening is treated as not known.",
      );
    }
  }
  const { state } = await store.registerBook({
    network: ctx.network.name,
    treasury,
    kind: status.kind,
    fromLedger: status.fromLedger,
    atCreation,
    ...(atCreation && status.creationTx ? { creationTx: status.creationTx } : {}),
    registeredAt: status.registeredAt,
  });
  await store.applySync(ctx.network.name, treasury, {
    movements,
    throughLedger: status.throughLedger,
    gaps: status.gaps,
    authority: status.authority as AuthorityEvent[],
    unknownEffects: status.unknownEffects,
    ...(startsAtCreation === undefined ? {} : { startsAtCreation }),
    crossChecks: status.crossChecks,
    now: state.lastSyncAt,
  });
  notes.push(
    "The pool supplied the movements as it stored them (their counterparties and transaction hashes), the ledgers it has read through, the gaps in them and the signer history approvers are recovered with. The sums are proved against the chain here; those details are the pool's record.",
  );
  return {
    source: `the pool at ${ctx.poolUrl()}, which has read the chain through ledger ${status.throughLedger} (its own cross-checks are in the notes)`,
    status,
    notes,
    openingFromPool,
  };
}

/**
 * Open a treasury's books by reading the chain from this computer: a smart treasury's creation is
 * verified when it is named, then everything is read, one budgeted read after another, until the
 * books reach the chain or the time limit ends the read, which is then said with how far it got.
 */
async function openFromChain(
  ctx: Ctx,
  env: BooksEnv,
  store: MemoryBooks,
  treasury: string,
  smart: boolean,
  o: Opts,
  checkpoint: Opening | undefined,
): Promise<Opened> {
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
    fromLedger =
      verifiedCreation?.ledger ??
      Math.max(
        health.oldestLedger,
        (o["from-ledger"] as number | undefined) ??
          (checkpoint ? checkpoint.ledger + 1 : health.oldestLedger),
      );
  }
  const { state } = await store.registerBook({
    network: ctx.network.name,
    treasury,
    kind: smart ? "smart" : "classic",
    fromLedger,
    atCreation: verifiedCreation !== undefined,
    ...(verifiedCreation ? { creationTx: verifiedCreation.tx } : {}),
    registeredAt: ctx.now(),
  });
  const seconds = readSeconds(o);
  const read = await syncUntilCaughtUp(env, store, state, {
    seconds,
    progress: (s, chain) => {
      if (!ctx.json) ctx.io.err(`Read through ledger ${s.throughLedger} of ${chain}...\n`);
    },
  });
  if (read.state.lastError) {
    throw new Error(`The chain could not be read: ${plain(read.state.lastError)}`);
  }
  return {
    source: `the chain directly (${smart ? (env.rpc?.url ?? "") : env.horizon.url})`,
    notes: [],
    openingFromPool: false,
    ...(read.reachedEnd
      ? {}
      : { stoppedAt: { through: read.state.throughLedger, chain: read.chainLedger } }),
  };
}

/** What a read that stopped early says: how far it got, why, and what to do. */
function stoppedNote(at: { through: number; chain: number }, seconds: number): string {
  return `The read of the chain stopped at ledger ${at.through} of ${at.chain} after ${seconds} seconds. Nothing after that ledger is read, so a balance that changed later is not proved. Run it again with a longer --timeout (for example --timeout ${seconds * 5}); every run reads from the start.`;
}

/** The statement a pool-mode read built: the opening the pool stated is labelled as its word. */
const labelPoolOpening = (st: Statement): Statement => ({
  ...st,
  opening: st.opening.kind === "creation" ? { ...st.opening, fromPool: true } : st.opening,
});

/** Approvers for every outgoing payment, read from the chain; notes for what could not be. */
async function approversOf(
  ctx: Ctx,
  env: BooksEnv,
  statement: Statement,
  authority: readonly AuthorityEvent[],
): Promise<{ provenance: readonly Provenance[]; notes: string[] }> {
  const notes: string[] = [];
  try {
    const got = await collectProvenance(
      { horizon: env.horizon, passphrase: ctx.network.passphrase, verifiers: verifiersOf(ctx) },
      statement,
      authority,
    );
    if (got.skipped.length > 0) {
      notes.push(
        `Approvers were looked up for the first ${got.provenance.length} outgoing transactions; ${got.skipped.length} more were not.`,
      );
    }
    return { provenance: got.provenance, notes };
  } catch (e) {
    notes.push(`Approvers could not be looked up (${e instanceof Error ? e.message : String(e)}).`);
    return { provenance: [], notes };
  }
}

/** Addresses in the history that only ever sent dust and look like one the treasury has paid. */
async function poisoningNotes(ctx: Ctx, treasury: string, st: Statement): Promise<string[]> {
  try {
    const known = await knownPayees(
      ctx,
      treasury,
      StrKey.isValidContract(treasury) ? "smart" : "classic",
    );
    return poisoningAttempts(dustOnlySenders(st), known).map(
      (x) =>
        `Possible address poisoning: ${x.sender} only ever sent dust and starts and ends like ${x.imitates}, which this treasury has paid. Never copy an address from the history.`,
    );
  } catch {
    // The look-alike comparison is extra; the statement does not depend on it.
    return [];
  }
}

/**
 * Build the statement of a treasury, proved against the chain from this computer. With a pool, the
 * pool's stored movements are the starting point and the proof is redone here against the chain;
 * without one (mainnet, or --direct) the chain is read from the start. Approvers and proposal links
 * are added last.
 */
export async function loadBooks(ctx: Ctx, treasury: string, o: Opts): Promise<LoadedBooks> {
  const smart = StrKey.isValidContract(treasury);
  const env = await booksEnv(ctx, o);
  if (smart && !env.rpc) {
    throw new UsageError("Reading a smart treasury needs a Soroban RPC: give --rpc URL.");
  }
  const checkpoint = o["opening-file"] ? readCheckpoint(o["opening-file"] as string) : undefined;
  const store = new MemoryBooks();
  const network = ctx.network.name;
  const usePool = o.direct !== true && network === "testnet";
  const opened = usePool
    ? await openFromPool(ctx, env, store, treasury, smart)
    : await openFromChain(ctx, env, store, treasury, smart, o, checkpoint);
  const built = await bookStatement(env, store, network, treasury, {
    ...(checkpoint ? { checkpoint } : {}),
    // A smart treasury's books are caught up from the pool's last ledger to now, here, so the proof is
    // made at the ledger the balance was read at. A classic one reads a balance that says when it last changed.
    sync: !(usePool && !smart),
  });
  if (!built) throw new Error("The books could not be built.");
  const authority = built.state.authority;
  let statement =
    usePool && opened.openingFromPool ? labelPoolOpening(built.statement) : built.statement;
  const notes: string[] = [...opened.notes, `Movements were read from ${opened.source}.`];
  if (opened.stoppedAt) {
    notes.push(stoppedNote(opened.stoppedAt, readSeconds(o)));
  }
  if (opened.status?.lastError) {
    notes.push(`The pool's last read of the chain failed: ${opened.status.lastError}`);
  }
  let provenance: readonly Provenance[] = [];
  if (o["no-approvers"] !== true) {
    const got = await approversOf(ctx, env, statement, authority);
    provenance = got.provenance;
    notes.push(...got.notes);
  }
  notes.push(...(await poisoningNotes(ctx, treasury, statement)));
  const asked = usePool || network === "testnet";
  const { links, lookedUp } = await linkProposals(ctx, statement, asked);
  statement = annotateStatement(statement, provenance, links, lookedUp);
  if (asked && !lookedUp) {
    notes.push(
      "The pool could not be asked which payments came from proposals, so none is called outside Motion Carried here.",
    );
  }
  for (const p of provenance) {
    if (p.kind === "unrecognized" || p.notes.length > 0) {
      notes.push(`Transaction ${p.txHash.slice(0, 12)}: ${p.notes.join(" ")}`.trim());
    }
  }
  // A transaction the pool recorded and the chain does not have makes the pool's record wrong, whatever the sums say.
  const missing = usePool ? provenance.filter((p) => p.absent) : [];
  if (missing.length > 0) {
    notes.push(
      `${missing.length} outgoing transaction${missing.length === 1 ? " the pool recorded is" : "s the pool recorded are"} not on the chain, so the pool's record cannot be right and this statement is not proved.`,
    );
    statement = { ...statement, proven: false };
  }
  statement = { ...statement, notes: [...statement.notes, ...notes] };
  return {
    statement,
    source: opened.source,
    provenance,
    links,
    ...(opened.status ? { status: opened.status } : {}),
    authority,
  };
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
  if (!wanted) return { links, lookedUp: false };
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
            });
          }
        }),
      );
    }
  } catch {
    return { links: new Map(), lookedUp: false };
  }
  if (list.length > 0 && links.size === 0) privateReadsHint(ctx, st.treasury);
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
  const env = await booksEnv(ctx, o);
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
  if (o.direct !== true && ctx.network.name === "testnet") {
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
