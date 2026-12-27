import {
  type AuditPack,
  type AuditVerification,
  type AuthorityEvent,
  annotateStatement,
  assertServesNetwork,
  type BookStatus,
  type ChainReaders,
  classicStartsAtCreation,
  collectProvenance,
  createHorizon,
  createRpc,
  DEFAULT_TESTNET_SECOND_RPC,
  dustOnlySenders,
  jsonGet,
  jsonRpc,
  type KnownPayee,
  linkProposals,
  type MovementJson,
  movementFromJson,
  type NetworkConfig,
  type Opening,
  orderNotes,
  type PasskeyOrigins,
  type PoolClient,
  PoolError,
  type ProposalLink,
  type Provenance,
  plain,
  poisoningAttempts,
  ReadRefused,
  type RuleView,
  readKnownPayees,
  type Statement,
  signersToday,
  smartVerifiersOf,
  verifyAuditPack,
  verifyCreation,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { MemoryBooks } from "./memory.js";
import { hostOf, sameNode } from "./second-rpc-compare.js";
import { type BooksEnv, bookStatement, syncUntilCaughtUp } from "./sync.js";

/** A second RPC the books are compared against, where one is known. */
const SECOND_RPC: Record<string, string> = {
  testnet: DEFAULT_TESTNET_SECOND_RPC,
};

/**
 * What the books read through. An RPC named by the caller is its own choice, so it is asked which
 * network it serves first and refused when that is not the one in use: a testnet node answering a
 * mainnet question would put the wrong chain's movements under the right name.
 *
 * The books are compared with a second RPC where the network has one, also when the caller names
 * its own first RPC (the same node twice proves nothing, so it is left out then). `secondRpcUrl`
 * names another one, or `false` for none (a page whose policy does not reach the default one). A
 * second RPC that cannot be read is a note in the statement; it never fails the first read.
 */
export async function openBooksEnv(
  network: NetworkConfig,
  now: () => number,
  rpcUrl?: string,
  secondRpcUrl?: string | false,
): Promise<BooksEnv> {
  const url = rpcUrl ?? network.rpcUrl;
  const second = secondRpcUrl === false ? undefined : (secondRpcUrl ?? SECOND_RPC[network.name]);
  const rpc = url ? jsonRpc(url) : undefined;
  if (rpc && rpcUrl) {
    await assertServesNetwork(
      { getNetwork: () => rpc.call<{ passphrase: string }>("getNetwork") },
      network,
    );
  }
  return {
    network,
    horizon: jsonGet(network.horizonUrl),
    ...(rpc ? { rpc } : {}),
    ...(rpc && second && url !== undefined && !sameNode(second, url)
      ? { rpc2: jsonRpc(second) }
      : {}),
    now,
  };
}

/** The pool keeps no books for the treasury: someone has to ask it to (`registerBook`). */
export class BooksNotKept extends ReadRefused {
  readonly treasury: string;
  readonly smart: boolean;
  constructor(treasury: string, smart: boolean) {
    super("The pool keeps no books for this treasury yet.");
    this.name = "BooksNotKept";
    this.treasury = treasury;
    this.smart = smart;
  }
}

export interface LoadedBooks {
  readonly statement: Statement;
  /** Where the movements came from, in words. */
  readonly source: string;
  readonly provenance: readonly Provenance[];
  readonly links: ReadonlyMap<string, ProposalLink>;
  readonly status?: BookStatus;
  readonly authority: readonly AuthorityEvent[];
  /** With `lookAlikes: "later"`: the look-alike sentences, which are not in `statement.notes`. Never rejects. */
  readonly lookAlikeNotes?: Promise<readonly string[]>;
}

export interface LoadBooksOptions {
  /** Horizon through the SDK, for the transactions behind payments and a classic account's payments (the books themselves are read through the `BooksEnv`). Made on first use. */
  readonly readers: ChainReaders;
  /**
   * The pool to ask. On the test network its stored movements are the starting point (the proof
   * is redone against the chain) unless `direct`, and it is asked which payments came from
   * proposals. Without one the chain is read from the start and no payment is linked to a proposal.
   */
  readonly pool?: { readonly client: PoolClient; readonly url: string };
  /** Read the chain yourself even where a pool is available. */
  readonly direct?: boolean;
  /** A stated opening balance, for a treasury the pool did not see created. */
  readonly checkpoint?: Opening;
  /** Reading the chain directly: the transaction that created a smart treasury, which is read and checked. */
  readonly creationTx?: string;
  /** Reading the chain directly: the first ledger of a smart treasury's books (default: the oldest the RPC keeps). */
  readonly fromLedger?: number;
  /** Reading the chain directly: the longest to read, in seconds, before stopping and saying how far it got. */
  readonly seconds: number;
  /** Said after "The read of the chain stopped ...": what the reader can do about it. */
  readonly stoppedAdvice?: string;
  /** Called after each budgeted read of the chain with the ledger reached and the chain's latest. */
  readonly progress?: (through: number, chain: number) => void;
  /** Look up who approved each outgoing payment (default true). */
  readonly approvers?: boolean;
  /**
   * The addresses this treasury has paid, to find look-alikes of them among dust senders. By
   * default what the pool and the chain show; a caller with more (a local payee book) gives its own.
   */
  readonly knownPayees?: () => Promise<readonly KnownPayee[]>;
  /**
   * `later`: the look-alike sentences are not waited for. The statement and its proof come back as
   * soon as they are made and `lookAlikeNotes` resolves with the sentences, which the caller shows
   * (and keeps in an audit pack) when they arrive. Default: waited for and part of the statement.
   */
  readonly lookAlikes?: "later";
  /**
   * The treasury's rules as they are now, for a smart treasury: a payment sent under a standing
   * order is then shown as sent under that order (its rule number and name, and the proposal that
   * made it when the pool has it). Without it such a payment is listed like any other with no proposal.
   */
  readonly rules?: () => Promise<readonly RuleView[]>;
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
  env: BooksEnv,
  pool: { readonly client: PoolClient; readonly url: string },
  store: MemoryBooks,
  treasury: string,
  smart: boolean,
): Promise<Opened> {
  const { client } = pool;
  let status: BookStatus;
  try {
    status = await client.bookStatus(treasury);
  } catch (e) {
    if (e instanceof PoolError && e.code === "not_found") throw new BooksNotKept(treasury, smart);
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
    network: env.network.name,
    treasury,
    kind: status.kind,
    fromLedger: status.fromLedger,
    atCreation,
    ...(atCreation && status.creationTx ? { creationTx: status.creationTx } : {}),
    registeredAt: status.registeredAt,
  });
  await store.applySync(env.network.name, treasury, {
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
    source: `the pool at ${pool.url}, which has read the chain through ledger ${status.throughLedger} (its own cross-checks are in the notes)`,
    status,
    notes,
    openingFromPool,
  };
}

/**
 * Open a treasury's books by reading the chain from here: a smart treasury's creation is verified
 * when it is named, then everything is read, one budgeted read after another, until the books
 * reach the chain or the time limit ends the read, which is then said with how far it got.
 */
async function openFromChain(
  env: BooksEnv,
  store: MemoryBooks,
  treasury: string,
  smart: boolean,
  o: LoadBooksOptions,
): Promise<Opened> {
  let fromLedger = 0;
  let verifiedCreation: { tx: string; ledger: number } | undefined;
  if (smart) {
    const rpc = env.rpc as NonNullable<typeof env.rpc>;
    const health = await rpc.call<{ oldestLedger: number }>("getHealth");
    if (o.creationTx) {
      // The opening is never taken on word: the creation is read from the chain and checked.
      const check = await verifyCreation(env, "smart", treasury, o.creationTx);
      if (!check.ok) throw new ReadRefused(check.message);
      verifiedCreation = { tx: o.creationTx, ledger: check.ledger };
    }
    fromLedger =
      verifiedCreation?.ledger ??
      Math.max(
        health.oldestLedger,
        o.fromLedger ?? (o.checkpoint ? o.checkpoint.ledger + 1 : health.oldestLedger),
      );
  }
  const { state } = await store.registerBook({
    network: env.network.name,
    treasury,
    kind: smart ? "smart" : "classic",
    fromLedger,
    atCreation: verifiedCreation !== undefined,
    ...(verifiedCreation ? { creationTx: verifiedCreation.tx } : {}),
    registeredAt: env.now(),
  });
  const read = await syncUntilCaughtUp(env, store, state, {
    seconds: o.seconds,
    progress: (s, chain) => o.progress?.(s.throughLedger, chain),
  });
  if (read.state.lastError) {
    throw new Error(`The chain could not be read: ${plain(read.state.lastError)}`);
  }
  return {
    source: `the chain directly (${smart ? hostOf(env.rpc?.url ?? "") : hostOf(env.horizon.url)})`,
    notes: [],
    openingFromPool: false,
    ...(read.reachedEnd
      ? {}
      : { stoppedAt: { through: read.state.throughLedger, chain: read.chainLedger } }),
  };
}

/** What a read that stopped early says: how far it got, why, and what to do. */
function stoppedNote(
  at: { through: number; chain: number },
  seconds: number,
  advice: string | undefined,
): string {
  return `The read of the chain stopped at ledger ${at.through} of ${at.chain} after ${seconds} seconds. Nothing after that ledger is read, so a balance that changed later is not proved.${advice ? ` ${advice}` : ""}`;
}

/** The statement a pool-mode read built: the opening the pool stated is labelled as its word. */
const labelPoolOpening = (st: Statement): Statement => ({
  ...st,
  opening: st.opening.kind === "creation" ? { ...st.opening, fromPool: true } : st.opening,
});

/** Approvers for every outgoing payment, read from the chain; notes for what could not be. */
async function approversOf(
  env: BooksEnv,
  statement: Statement,
  authority: readonly AuthorityEvent[],
): Promise<{ provenance: readonly Provenance[]; notes: string[] }> {
  const notes: string[] = [];
  try {
    const got = await collectProvenance(
      {
        horizon: env.horizon,
        passphrase: env.network.passphrase,
        verifiers: smartVerifiersOf(env.network),
      },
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
export async function poisoningNotes(
  known: () => Promise<readonly KnownPayee[]>,
  st: Statement,
): Promise<string[]> {
  // With no address that only ever sent dust there is nothing to compare, so the chain is not read
  // for the treasury's payees at all (that read takes most of a minute's patience on a busy node).
  const senders = dustOnlySenders(st);
  if (senders.length === 0) return [];
  try {
    return poisoningAttempts(senders, await known()).map(
      (x) =>
        `Possible address poisoning: ${x.sender} only ever sent dust and starts and ends like ${x.imitates}, which this treasury has paid. Never copy an address from the history.`,
    );
  } catch {
    // The look-alike comparison is extra; the statement does not depend on it.
    return [];
  }
}

/**
 * Build the statement of a treasury, proved against the chain from here. With a pool on the test
 * network, the pool's stored movements are the starting point and the proof is redone against the
 * chain; without one (mainnet, or `direct`) the chain is read from the start. Approvers and proposal
 * links are added last. Throws `BooksNotKept` when the pool keeps no books for the treasury and
 * `ReadRefused` when a smart treasury is asked for without an RPC.
 */
export async function loadBooks(
  env: BooksEnv,
  treasury: string,
  o: LoadBooksOptions,
): Promise<LoadedBooks> {
  const smart = StrKey.isValidContract(treasury);
  if (smart && !env.rpc) {
    throw new ReadRefused(
      "Reading a smart treasury needs a Soroban RPC, and none is configured for this network.",
    );
  }
  const store = new MemoryBooks();
  const network = env.network.name;
  const pool = o.pool;
  const usePool = pool !== undefined && o.direct !== true && network === "testnet";
  const opened = usePool
    ? await openFromPool(env, pool, store, treasury, smart)
    : await openFromChain(env, store, treasury, smart, o);
  // The rules, read once: the tokens the treasury has a rule for are read for their decimals, and the
  // standing orders are named on the payments sent under them.
  let rules: readonly RuleView[] | undefined;
  let rulesFailure: string | undefined;
  if (o.rules && smart) {
    try {
      rules = await o.rules();
    } catch (e) {
      rulesFailure = e instanceof Error ? e.message : String(e);
    }
  }
  const ruleTokens = new Set<string>();
  for (const r of rules ?? []) {
    if (r.scope.kind === "call" && r.scope.contract !== treasury) ruleTokens.add(r.scope.contract);
  }
  const built = await bookStatement(env, store, network, treasury, {
    ruleTokens,
    ...(o.checkpoint ? { checkpoint: o.checkpoint } : {}),
    // A smart treasury's books are caught up from the pool's last ledger to now, here, so the proof is
    // made at the ledger the balance was read at. A classic one reads a balance that says when it last changed.
    sync: !(usePool && !smart),
    source: usePool ? "pool" : "chain",
  });
  if (!built) throw new Error("The books could not be built.");
  const authority = built.state.authority;
  let statement =
    usePool && opened.openingFromPool ? labelPoolOpening(built.statement) : built.statement;
  const notes: string[] = [...opened.notes, `Movements were read from ${opened.source}.`];
  if (opened.stoppedAt) {
    notes.push(stoppedNote(opened.stoppedAt, o.seconds, o.stoppedAdvice));
  }
  if (opened.status?.lastError) {
    notes.push(`The pool's last read of the chain failed: ${opened.status.lastError}`);
  }
  const known =
    o.knownPayees ??
    (pool
      ? async () =>
          (await readKnownPayees(o.readers, env.network, treasury, smart ? "smart" : "classic"))
            .known
      : undefined);
  // The look-alike comparison starts now and runs beside the approvers' lookups.
  const lookAlikes: Promise<{ ok: true; notes: string[] } | { ok: false; error: unknown }> = known
    ? poisoningNotes(known, statement).then(
        (list) => ({ ok: true as const, notes: list }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    : Promise.resolve({ ok: true as const, notes: [] });
  let provenance: readonly Provenance[] = [];
  if (o.approvers !== false) {
    const got = await approversOf(env, statement, authority);
    provenance = got.provenance;
    notes.push(...got.notes);
  }
  if (o.lookAlikes !== "later") {
    const done = await lookAlikes;
    if (!done.ok) throw done.error;
    notes.push(...done.notes);
  }
  const asked = pool !== undefined;
  const { links, lookedUp } = pool
    ? await linkProposals(pool.client, o.readers, statement, asked)
    : { links: new Map<string, ProposalLink>(), lookedUp: false };
  let orderSentences = new Map<number, string>();
  if (rules) orderSentences = await orderNotes(pool?.client, treasury, rules);
  else if (rulesFailure !== undefined) {
    notes.push(
      `The treasury's rules could not be read (${rulesFailure}), so a payment sent under a standing order is listed without saying so.`,
    );
  }
  statement = annotateStatement(statement, provenance, links, lookedUp, "the pool", orderSentences);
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
    ...(o.lookAlikes === "later"
      ? { lookAlikeNotes: lookAlikes.then((d) => (d.ok ? d.notes : [])) }
      : {}),
  };
}

/**
 * Re-check an audit pack against the chain: what still holds and what can no longer be checked.
 * The pack's own results are not trusted; see `verifyAuditPack`.
 */
export function verifyPack(
  env: BooksEnv,
  pack: AuditPack,
  attesting: {
    /** The sites a passkey attestation is accepted from; the product's own by default. */
    readonly passkey?: PasskeyOrigins;
    /** Where today's signers are read from; the network's public endpoints by default. */
    readonly readers?: () => ChainReaders;
  } = {},
): Promise<AuditVerification> {
  const readers =
    attesting.readers ??
    (() => ({ rpc: createRpc(env.network), horizon: createHorizon(env.network) }));
  return verifyAuditPack(pack, {
    ...(attesting.passkey ? { passkey: attesting.passkey } : {}),
    treasuryState: () => signersToday(readers(), pack),
    horizon: env.horizon,
    ...(env.rpc ? { rpc: env.rpc } : {}),
    passphrase: env.network.passphrase,
    verifiers: smartVerifiersOf(env.network),
  });
}
