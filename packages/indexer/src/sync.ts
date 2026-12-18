import {
  type AssetKey,
  type BooksTarget,
  buildStatement,
  type ChainBalance,
  type CoverageGap,
  foldToFit,
  type JsonGet,
  type JsonRpc,
  movementFromJson,
  movementToJson,
  type NetworkConfig,
  type Opening,
  readClassicBalances,
  readSmartBalances,
  type Statement,
  scanClassicAccount,
  scanTreasuryEvents,
} from "@motion-carried/core";
import {
  type BookState,
  type BooksStore,
  type CrossCheck,
  MAX_MOVEMENTS_PER_BOOK,
} from "./types.js";

/** What a sync needs from the network: Horizon, the Soroban RPC, and an optional second RPC to compare with. */
export interface BooksEnv {
  readonly network: NetworkConfig;
  readonly horizon: JsonGet;
  readonly rpc?: JsonRpc;
  readonly rpc2?: JsonRpc;
  readonly now: () => number;
  /** What one read of one treasury may spend; a read that runs out stops cleanly and the next one resumes. */
  readonly budget?: { readonly pages: number; readonly seconds: number };
  /**
   * Token contracts (other than Stellar Asset Contracts, which are recognised by themselves) whose
   * balances are proved. Any other contract that reports transfers to a treasury is listed as
   * unverified, because anyone can deploy one.
   */
  readonly verifiedTokens?: ReadonlySet<string>;
  readonly dustAt?: (asset: AssetKey, decimals: number) => bigint;
}

const DEFAULT_BUDGET = { pages: 150, seconds: 25 } as const;
/** Most distinct unverified token contracts one read keeps movements of. */
const MAX_UNVERIFIED_TOKENS = 10;

const WINDOW_CHECK = 17_280; // about one day of ledgers

/**
 * Bring one treasury's books up to date. A smart treasury is read from contract events, a classic
 * one from Horizon's effects and fees. Safe to repeat: movements already stored are not stored
 * again, and a failed read changes nothing but the error shown. A start older than the RPC keeps
 * becomes a recorded gap, never a quiet patch.
 */
export async function syncBook(
  env: BooksEnv,
  store: BooksStore,
  state: BookState,
): Promise<BookState> {
  const reg = state.registration;
  const now = env.now();
  try {
    if (reg.kind === "classic") {
      const b = env.budget ?? DEFAULT_BUDGET;
      const scan = await scanClassicAccount(env.horizon, reg.treasury, state.cursors, {
        maxPages: b.pages,
        deadline: Date.now() + b.seconds * 1000,
        priorThrough: state.throughLedger,
      });
      let startsAtCreation = state.startsAtCreation;
      if (state.cursors.effects === undefined && scan.startsAtCreation !== undefined) {
        startsAtCreation = scan.startsAtCreation;
      }
      const room = Math.max(0, MAX_MOVEMENTS_PER_BOOK - state.movements);
      const fitted = foldToFit(scan.movements, {
        room,
        scanFrom: `${state.cursors.effects ?? ""}|${state.cursors.transactions ?? ""}`,
        ...(env.dustAt ? { dustAt: env.dustAt } : {}),
      });
      const gaps: CoverageGap[] = [...scan.gaps];
      if (fitted.droppedFrom !== undefined) {
        gaps.push({
          from: fitted.droppedFrom,
          to: scan.throughLedger,
          reason: `this treasury has more than ${MAX_MOVEMENTS_PER_BOOK} movements; the rest are not kept`,
        });
      }
      const next = await store.applySync(reg.network, reg.treasury, {
        basedOn: { throughLedger: state.throughLedger, fromLedger: reg.fromLedger },
        movements: fitted.movements.map(movementToJson),
        throughLedger: scan.throughLedger,
        cursors: scan.cursors,
        gaps,
        authority: scan.authority,
        unknownEffects: scan.unknownEffects,
        ...(startsAtCreation === undefined ? {} : { startsAtCreation }),
        now,
      });
      return await crossCheckClassic(env, store, next, fitted.movements.length > 0);
    }
    if (!env.rpc) throw new Error("This pool has no Soroban RPC to read a smart treasury from.");
    const from = state.throughLedger > 0 ? state.throughLedger + 1 : reg.fromLedger;
    const b = env.budget ?? DEFAULT_BUDGET;
    const scan = await scanTreasuryEvents(env.rpc, reg.treasury, env.network.passphrase, from, {
      maxPages: b.pages,
      deadline: Date.now() + b.seconds * 1000,
    });
    // Any contract can report a transfer to this treasury. Only so many such token contracts are kept,
    // and none at all once the book is half full, so they cannot crowd out the real movements.
    const unverified = new Set<string>();
    let ignored = 0;
    const real = scan.movements.filter((m) => {
      if (!m.asset.startsWith("contract:") || env.verifiedTokens?.has(m.asset.slice(9)))
        return true;
      unverified.add(m.asset);
      if (state.movements > MAX_MOVEMENTS_PER_BOOK / 2 || unverified.size > MAX_UNVERIFIED_TOKENS) {
        ignored += 1;
        return false;
      }
      return true;
    });
    const room = Math.max(0, MAX_MOVEMENTS_PER_BOOK - state.movements);
    const fitted = foldToFit(real, {
      room,
      scanFrom: from,
      ...(env.dustAt ? { dustAt: env.dustAt } : {}),
    });
    const gaps = [...scan.gaps];
    if (fitted.droppedFrom !== undefined) {
      gaps.push({
        from: fitted.droppedFrom,
        to: scan.throughLedger,
        reason: `this treasury has more than ${MAX_MOVEMENTS_PER_BOOK} movements; the rest are not kept`,
      });
    }
    const next = await store.applySync(reg.network, reg.treasury, {
      basedOn: { throughLedger: state.throughLedger, fromLedger: reg.fromLedger },
      movements: fitted.movements.map(movementToJson),
      throughLedger: scan.throughLedger,
      gaps,
      ...(ignored > 0
        ? {
            unknownEffects: [
              `ignored: ${ignored} transfer${ignored === 1 ? "" : "s"} of token contracts that are not proved (only ${MAX_UNVERIFIED_TOKENS} are kept per read)`,
            ],
          }
        : {}),
      now,
    });
    return await crossCheckSecondRpc(env, store, next, fitted.movements.length > 0);
  } catch (e) {
    return store.applySync(reg.network, reg.treasury, {
      movements: [],
      throughLedger: state.throughLedger,
      error: e instanceof Error ? e.message : String(e),
      now,
    });
  }
}

const keyOf = (m: { txHash: string; asset: string }): string => `${m.txHash} ${m.asset}`;

/**
 * Compare a classic treasury's movements, read from Horizon, with the contract events of the
 * same ledgers, read from the RPC, transaction by transaction and asset by asset. Two sources that
 * were built separately agreeing is worth more than one proof; a disagreement is shown.
 */
async function crossCheckClassic(
  env: BooksEnv,
  store: BooksStore,
  state: BookState,
  changed: boolean,
): Promise<BookState> {
  if (!env.rpc) return state;
  const prior = state.crossChecks.find((c) => c.id === "effects-vs-events");
  if (prior && !changed && env.now() - prior.checkedAt < 600) return state;
  const reg = state.registration;
  const scan = await scanTreasuryEvents(
    env.rpc,
    reg.treasury,
    env.network.passphrase,
    Math.max(1, state.throughLedger - WINDOW_CHECK),
  );
  const lo =
    scan.gaps.length > 0
      ? (scan.gaps[0]?.to ?? 0) + 1
      : Math.max(1, state.throughLedger - WINDOW_CHECK);
  const hi = Math.min(scan.throughLedger, state.throughLedger);
  if (lo > hi) return state; // the RPC holds nothing inside the range the books cover: nothing to compare
  const stored = (
    await store.movementsOf(reg.network, reg.treasury, { limit: MAX_MOVEMENTS_PER_BOOK })
  )
    .map(movementFromJson)
    .filter((m) => m.ledger >= lo && m.ledger <= hi);
  const net = (
    ms: readonly { txHash: string; asset: string; delta: bigint }[],
  ): Map<string, bigint> => {
    const out = new Map<string, bigint>();
    for (const m of ms) {
      if (m.asset.startsWith("pool:")) continue; // pool shares are not events
      out.set(keyOf(m), (out.get(keyOf(m)) ?? 0n) + m.delta);
    }
    for (const [k, v] of out) if (v === 0n) out.delete(k);
    return out;
  };
  const a = net(
    stored.filter((m) => !(m.asset.includes(":") && m.asset.split(":")[1] === reg.treasury)),
  );
  const b = net(
    scan.movements.filter(
      (m) =>
        m.ledger >= lo &&
        m.ledger <= hi &&
        !(m.asset.includes(":") && m.asset.split(":")[1] === reg.treasury),
    ),
  );
  const differing = [...new Set([...a.keys(), ...b.keys()])].filter(
    (k) => (a.get(k) ?? 0n) !== (b.get(k) ?? 0n),
  );
  const check: CrossCheck = {
    id: "effects-vs-events",
    ok: differing.length === 0,
    text:
      differing.length === 0
        ? `Horizon's effects and the RPC's contract events agree on ${a.size} transaction-asset pair${a.size === 1 ? "" : "s"} in ledgers ${lo} to ${hi}.`
        : `Horizon's effects and the RPC's events disagree on ${differing.length} of ${new Set([...a.keys(), ...b.keys()]).size} pairs in ledgers ${lo} to ${hi}, for example ${differing[0]}.`,
    checkedAt: env.now(),
    fromLedger: lo,
    toLedger: hi,
  };
  return store.applySync(reg.network, reg.treasury, {
    movements: [],
    throughLedger: state.throughLedger,
    crossChecks: [check],
    now: env.now(),
  });
}

/** Ask a second RPC for the same events and compare ids with what is stored, over the last day or so. */
async function crossCheckSecondRpc(
  env: BooksEnv,
  store: BooksStore,
  state: BookState,
  changed: boolean,
): Promise<BookState> {
  if (!env.rpc2) return state;
  const prior = state.crossChecks.find((c) => c.id === "second-rpc");
  if (prior && !changed && env.now() - prior.checkedAt < 900) return state;
  const reg = state.registration;
  const start = Math.max(reg.fromLedger, state.throughLedger - WINDOW_CHECK);
  let check: CrossCheck;
  try {
    const scan = await scanTreasuryEvents(env.rpc2, reg.treasury, env.network.passphrase, start);
    const lo = scan.gaps.length > 0 ? (scan.gaps[0]?.to ?? 0) + 1 : start;
    const hi = Math.min(scan.throughLedger, state.throughLedger);
    if (lo > hi) return state; // the second RPC holds nothing inside the range the books cover
    const mine = (
      await store.movementsOf(reg.network, reg.treasury, { limit: MAX_MOVEMENTS_PER_BOOK })
    )
      .filter((m) => m.source === "events" && m.ledger >= lo && m.ledger <= hi)
      .map((m) => m.id);
    const theirs = scan.movements.filter((m) => m.ledger >= lo && m.ledger <= hi).map((m) => m.id);
    const a = new Set(mine);
    const b = new Set(theirs);
    const onlyMine = mine.filter((x) => !b.has(x));
    const onlyTheirs = theirs.filter((x) => !a.has(x));
    check = {
      id: "second-rpc",
      ok: onlyMine.length === 0 && onlyTheirs.length === 0,
      text:
        onlyMine.length === 0 && onlyTheirs.length === 0
          ? `A second RPC (${env.rpc2.url}) returned exactly the same ${b.size} movement${b.size === 1 ? "" : "s"} for ledgers ${lo} to ${hi}.`
          : `A second RPC (${env.rpc2.url}) differs for ledgers ${lo} to ${hi}: ${onlyMine.length} movement${onlyMine.length === 1 ? "" : "s"} only here, ${onlyTheirs.length} only there.`,
      checkedAt: env.now(),
      fromLedger: lo,
      toLedger: hi,
    };
  } catch (e) {
    check = {
      id: "second-rpc",
      ok: false,
      text: `The second RPC could not be read (${e instanceof Error ? e.message : String(e)}), so its comparison is missing.`,
      checkedAt: env.now(),
      fromLedger: start,
      toLedger: state.throughLedger,
    };
  }
  return store.applySync(reg.network, reg.treasury, {
    movements: [],
    throughLedger: state.throughLedger,
    crossChecks: [check],
    now: env.now(),
  });
}

export interface StatementOptions {
  /** Balances a person states at a ledger, for a treasury that was not registered at creation. */
  readonly checkpoint?: Opening;
  readonly dustAtMost?: (asset: string, decimals: number) => bigint;
  /** Bring the books up to the chain first (default). Off when the movements were handed in and must stay as given. */
  readonly sync?: boolean;
}

/**
 * The statement of one registered treasury, proved against the chain as it is now. The balance is
 * read first, at the ledger the chain answers for; the books are brought up to at least that ledger;
 * only then are movements summed, up to that same ledger. The balance is also read from the second
 * RPC when there is one, and the two answers are compared in the notes.
 */
export async function bookStatement(
  env: BooksEnv,
  store: BooksStore,
  network: BooksTarget["network"],
  treasury: string,
  opts: StatementOptions = {},
): Promise<{ statement: Statement; state: BookState } | undefined> {
  let state = await store.getBook(network, treasury);
  if (!state) return undefined;
  const reg = state.registration;
  const notes: string[] = [];
  let balances: ChainBalance[] = [];
  let decimals: Record<string, number> = {};
  let loaded: Awaited<ReturnType<BooksStore["movementsOf"]>> | undefined;
  if (reg.kind === "classic") {
    balances = (await readClassicBalances(env.horizon, reg.treasury)).balances;
    const readAt = Math.max(0, ...balances.map((b) => b.ledger));
    if (state.throughLedger < readAt && opts.sync !== false)
      state = await syncBook(env, store, state);
  } else {
    if (opts.sync !== false && env.now() - state.lastSyncAt > 3) {
      state = await syncBook(env, store, state);
    }
    if (env.rpc) {
      // Every smart treasury holds XLM; other tokens are the ones that moved or that a checkpoint names.
      // A token contract that is not an asset's own contract is not read: it cannot be proved, and
      // each read is a simulation that a stranger's fake token would make the pool pay for.
      const provable = (a: AssetKey): boolean =>
        !a.startsWith("contract:") || env.verifiedTokens?.has(a.slice(9)) === true;
      loaded ??= await store.movementsOf(network, treasury, { limit: MAX_MOVEMENTS_PER_BOOK });
      const assets = [
        ...new Set([
          "native",
          ...Object.keys(opts.checkpoint?.balances ?? {}),
          ...loaded.map((m) => m.asset),
        ]),
      ].filter(provable);
      const read = await readSmartBalances(env.rpc, env.network.passphrase, treasury, assets);
      balances = read.balances;
      decimals = read.decimals;
      const readAt = Math.max(0, ...balances.map((b) => (b.error ? 0 : b.ledger)));
      if (state.throughLedger < readAt && opts.sync !== false) {
        state = await syncBook(env, store, state);
        loaded = undefined; // the catch-up may have stored more
      }
      if (env.rpc2) {
        try {
          const two = await readSmartBalances(env.rpc2, env.network.passphrase, treasury, assets);
          const pairs = two.balances.flatMap((b) => {
            const mine = balances.find((x) => x.asset === b.asset);
            return mine && !mine.error && !b.error && mine.ledger === b.ledger
              ? [[mine, b] as const]
              : [];
          });
          const differing = pairs.filter(([a, b]) => a.balance !== b.balance);
          notes.push(
            differing.length > 0
              ? `The two RPCs report different balances for ${differing.map(([a]) => a.asset).join(", ")} at the same ledger.`
              : pairs.length > 0
                ? `A second RPC (${env.rpc2.url}) reported the same balance for ${pairs.length} asset${pairs.length === 1 ? "" : "s"} at the same ledger.`
                : "A second RPC answered at different ledgers from the first, so its balances were not comparable this time.",
          );
        } catch (e) {
          notes.push(
            `The second RPC could not be read for balances (${e instanceof Error ? e.message : String(e)}).`,
          );
        }
      }
    }
  }
  // Loaded once: reused from the smart branch when nothing was stored after it read them.
  const movements = (
    loaded ?? (await store.movementsOf(network, treasury, { limit: MAX_MOVEMENTS_PER_BOOK }))
  ).map(movementFromJson);
  for (const c of state.crossChecks) notes.push(c.text);
  for (const u of state.unknownEffects.slice(0, 5)) {
    notes.push(
      u.startsWith("ignored: ")
        ? `Left out of the books: ${u.slice(9)}.`
        : `An effect this program does not read touched the account: ${u}. The books may be missing a movement.`,
    );
  }
  if (state.lastError) notes.push(`The last sync failed: ${state.lastError}`);
  const atCreation = reg.atCreation || state.startsAtCreation === true;
  const needsCheckpoint = !opts.checkpoint && !atCreation;
  const startLedger = reg.kind === "classic" ? 0 : Math.max(0, reg.fromLedger - 1);
  if (needsCheckpoint) {
    notes.push(
      "This treasury's creation was not shown to the pool, so its opening balance is not known. State the balances at a ledger (a checkpoint) to prove what happened after it.",
    );
  }
  const statement = buildStatement({
    network,
    treasury,
    kind: reg.kind,
    movements,
    opening:
      opts.checkpoint ??
      (needsCheckpoint
        ? { ledger: startLedger, balances: {}, kind: "unknown" }
        : { ledger: startLedger, balances: {}, kind: "creation" }),
    coverage: {
      fromLedger: reg.kind === "classic" ? 1 : reg.fromLedger,
      throughLedger: state.throughLedger,
      gaps: [
        ...state.gaps,
        ...(needsCheckpoint
          ? [
              {
                from: 1,
                to: Math.max(1, reg.fromLedger - 1),
                reason:
                  "the treasury's creation was not shown to the pool, so its opening balance is unknown",
              },
            ]
          : []),
      ],
    },
    chain: balances,
    builtAt: env.now(),
    ...(reg.kind === "classic" ? { chainComplete: true } : {}),
    ...(env.verifiedTokens ? { verifiedTokens: env.verifiedTokens } : {}),
    ...(Object.keys(decimals).length > 0 ? { decimals } : {}),
    ...(opts.dustAtMost ? { dustAtMost: opts.dustAtMost } : {}),
    notes,
  });
  return { statement, state };
}
