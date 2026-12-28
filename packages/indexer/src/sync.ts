import {
  type AssetKey,
  type BooksTarget,
  buildStatement,
  type ChainBalance,
  type CoverageGap,
  foldToFit,
  horizonTip,
  type JsonGet,
  type JsonRpc,
  type Movement,
  movementFromJson,
  movementToJson,
  type NetworkConfig,
  type Opening,
  readClassicBalances,
  readSmartBalances,
  readTokenDecimals,
  type Statement,
  scanClassicAccount,
  scanTreasuryEvents,
} from "@motion-carried/core";
import { compareMovements, hostOf, MOST_DIFFERENCES_SAID } from "./second-rpc-compare.js";
import {
  type BookState,
  type BooksStore,
  type CrossCheck,
  MAX_MOVEMENTS_PER_BOOK,
  SOFT_MOVEMENTS_PER_BOOK,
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
      const fitted = foldToFit(scan.movements, {
        ...roomOf(state),
        ...(env.dustAt ? { dustAt: env.dustAt } : {}),
      });
      const full = fullBook(fitted, scan.throughLedger);
      const next = await store.applySync(reg.network, reg.treasury, {
        basedOn: { throughLedger: state.throughLedger, fromLedger: reg.fromLedger },
        movements: fitted.movements.map(movementToJson),
        throughLedger: scan.throughLedger,
        cursors: scan.cursors,
        gaps: [...scan.gaps, ...full.gaps],
        authority: scan.authority,
        unknownEffects: [...scan.unknownEffects, ...full.notes],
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
    const decimals = await decimalsOf(env.rpc, env.network.passphrase, real);
    const fitted = foldToFit(real, {
      ...roomOf(state),
      decimals,
      ...(env.dustAt ? { dustAt: env.dustAt } : {}),
    });
    const full = fullBook(fitted, scan.throughLedger);
    const next = await store.applySync(reg.network, reg.treasury, {
      basedOn: { throughLedger: state.throughLedger, fromLedger: reg.fromLedger },
      movements: fitted.movements.map(movementToJson),
      throughLedger: scan.throughLedger,
      gaps: [...scan.gaps, ...full.gaps],
      unknownEffects: [
        ...full.notes,
        ...(ignored > 0
          ? [
              `ignored: ${ignored} transfer${ignored === 1 ? "" : "s"} of token contracts that are not proved (only ${MAX_UNVERIFIED_TOKENS} are kept per read)`,
            ]
          : []),
      ],
      now,
    });
    return await crossCheckSecondRpc(env, store, next, fitted.movements.length > 0);
  } catch (e) {
    return store.applySync(reg.network, reg.treasury, {
      movements: [],
      throughLedger: state.throughLedger,
      error: publicMessage(e),
      now,
    });
  }
}

/**
 * A failure as a book shows it to every reader. An address in the text is removed: an operator's
 * node address can carry a key, and a book is public.
 */
export const publicMessage = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e))
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(address removed)")
    .slice(0, 400);

/** What a read may add: rows in all, and rows incoming transfers may take before they are all folded. */
const roomOf = (state: BookState): { room: number; noiseRoom: number } => ({
  room: Math.max(0, MAX_MOVEMENTS_PER_BOOK - state.movements),
  noiseRoom: Math.max(0, SOFT_MOVEMENTS_PER_BOOK - state.movements),
});

/** The gap and the note a read leaves when the book was too full to keep all of it: from where, and how much. */
function fullBook(
  fitted: ReturnType<typeof foldToFit>,
  through: number,
): { gaps: CoverageGap[]; notes: string[] } {
  if (fitted.droppedFrom === undefined) return { gaps: [], notes: [] };
  return {
    gaps: [
      {
        from: fitted.droppedFrom,
        to: through,
        reason: `this treasury has more than ${MAX_MOVEMENTS_PER_BOOK} movements; the rest are not kept`,
      },
    ],
    notes: [
      `ignored: ${fitted.dropped} movement${fitted.dropped === 1 ? "" : "s"} from ledger ${fitted.droppedFrom} on, because this treasury's book is full`,
    ],
  };
}

/** The decimals of the verified token contracts in a read (others have seven), so dust is judged by the token's own scale. */
async function decimalsOf(
  rpc: NonNullable<BooksEnv["rpc"]>,
  passphrase: string,
  movements: readonly { asset: string }[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const asset of new Set(movements.map((m) => m.asset))) {
    if (!asset.startsWith("contract:")) continue;
    const d = await readTokenDecimals(rpc, passphrase, asset.slice(9));
    if (d !== undefined) out[asset] = d;
  }
  return out;
}

export interface CatchUp {
  readonly state: BookState;
  /** The book is at the ledger the chain had when the last read began. */
  readonly reachedEnd: boolean;
  /** The ledger the chain had when the last read began. */
  readonly chainLedger: number;
}

/**
 * Read one book to the end of what the chain holds, one budgeted read after another, for at most
 * `seconds`. A read that fails or stops moving ends it: the state says why (`lastError`), and
 * `reachedEnd` is false whenever the books are not yet at the chain's ledger. Nothing is claimed
 * about a book that did not get there.
 */
export async function syncUntilCaughtUp(
  env: BooksEnv,
  store: BooksStore,
  start: BookState,
  opts: { readonly seconds: number; readonly progress?: (state: BookState, chain: number) => void },
): Promise<CatchUp> {
  const until = Date.now() + opts.seconds * 1000;
  const slice = env.budget ?? DEFAULT_BUDGET;
  let state = start;
  for (;;) {
    const chainLedger =
      state.registration.kind === "classic"
        ? (await horizonTip(env.horizon)).latest
        : ((await env.rpc?.call<{ latestLedger: number }>("getHealth"))?.latestLedger ?? 0);
    const before = JSON.stringify([state.throughLedger, state.cursors]);
    const left = (until - Date.now()) / 1000;
    state = await syncBook(
      {
        ...env,
        budget: { pages: slice.pages, seconds: Math.max(1, Math.min(slice.seconds, left)) },
      },
      store,
      state,
    );
    if (state.lastError !== undefined) return { state, reachedEnd: false, chainLedger };
    opts.progress?.(state, chainLedger);
    if (state.throughLedger >= chainLedger) return { state, reachedEnd: true, chainLedger };
    // Out of time, or a read that moved nothing: the book is not there, and the state says how far it is.
    if (Date.now() >= until || JSON.stringify([state.throughLedger, state.cursors]) === before) {
      return { state, reachedEnd: false, chainLedger };
    }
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
  if (lo > hi) {
    // The RPC holds nothing inside the range the books cover: say so, so that an older agreement stays no longer.
    return store.applySync(reg.network, reg.treasury, {
      movements: [],
      throughLedger: state.throughLedger,
      crossChecks: [
        {
          id: "effects-vs-events",
          ok: false,
          text: `Horizon's effects were not compared with the RPC's contract events this time: the RPC holds no ledger inside the range the books cover (${Math.max(1, state.throughLedger - WINDOW_CHECK)} to ${state.throughLedger}).`,
          checkedAt: env.now(),
          fromLedger: Math.max(1, state.throughLedger - WINDOW_CHECK),
          toLedger: state.throughLedger,
        },
      ],
      now: env.now(),
    });
  }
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
    text: effectsVsEventsText(lo, hi, a, b, differing),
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

/**
 * What the comparison of Horizon's effects with the RPC's contract events says. Two empty sides are
 * not an agreement about anything, and the sentence does not call them one.
 */
export function effectsVsEventsText(
  lo: number,
  hi: number,
  mine: ReadonlyMap<string, bigint>,
  theirs: ReadonlyMap<string, bigint>,
  differing: readonly string[],
): string {
  if (differing.length === 0 && mine.size === 0 && theirs.size === 0) {
    return `Horizon's effects and the RPC's contract events were not compared on any transaction: neither shows one that touched this treasury in ledgers ${lo} to ${hi}.`;
  }
  if (differing.length === 0) {
    return `Horizon's effects and the RPC's contract events agree on ${mine.size} transaction-asset pair${mine.size === 1 ? "" : "s"} in ledgers ${lo} to ${hi}.`;
  }
  return `Horizon's effects and the RPC's events disagree on ${differing.length} of ${new Set([...mine.keys(), ...theirs.keys()]).size} pairs in ledgers ${lo} to ${hi}, for example ${differing[0]}.`;
}

/** Whether a token's balance can be proved: native, a Stellar Asset Contract, or a verified token contract. */
const provableAsset = (env: BooksEnv, a: AssetKey): boolean =>
  !a.startsWith("contract:") || env.verifiedTokens?.has(a.slice(9)) === true;

/** What reading the same balances from both RPCs found. */
interface BalanceComparison {
  /** Assets whose two answers were at the same ledger and were compared. */
  readonly compared: number;
  /** Where the first compared pair was read: "ledger 5", or "ledgers 5 and 7, with nothing moving between them". */
  readonly where?: string;
  /** Assets that could not be compared: a read failed, or the two answered at different ledgers. */
  readonly skipped: number;
  readonly differing: readonly string[];
}

/**
 * The closing balance of each asset from both RPCs. A pair is compared when both were read at one
 * ledger, or when `quiet` says the asset did not move between the two ledgers (two nodes rarely
 * answer at exactly the same ledger); any other pair is left out and counted as skipped.
 */
async function compareBalances(
  env: BooksEnv,
  rpc: NonNullable<BooksEnv["rpc"]>,
  rpc2: NonNullable<BooksEnv["rpc2"]>,
  treasury: string,
  assets: readonly AssetKey[],
  quiet: (asset: AssetKey, after: number, through: number) => boolean,
): Promise<BalanceComparison> {
  const one = (await readSmartBalances(rpc, env.network.passphrase, treasury, assets)).balances;
  const two = (await readSmartBalances(rpc2, env.network.passphrase, treasury, assets)).balances;
  const differing: string[] = [];
  let compared = 0;
  let where: string | undefined;
  for (const b of two) {
    const a = one.find((x) => x.asset === b.asset);
    if (!a || a.error || b.error) continue;
    const low = Math.min(a.ledger, b.ledger);
    const high = Math.max(a.ledger, b.ledger);
    if (a.ledger !== b.ledger && !quiet(a.asset, low, high)) continue;
    const at =
      a.ledger === b.ledger
        ? `ledger ${a.ledger}`
        : `ledgers ${a.ledger} here and ${b.ledger} there, with nothing moving between them`;
    compared += 1;
    where ??= at;
    if (a.balance !== b.balance) {
      differing.push(
        `the closing balance of ${a.asset} at ${at}: ${a.balance} base units here, ${b.balance} there`,
      );
    }
  }
  return {
    compared,
    ...(where === undefined ? {} : { where }),
    skipped: assets.length - compared,
    differing,
  };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The most differences a verdict spells out; the rest are counted. */

/** The widest span of ledgers asked of the second RPC at once; a node that refuses it is asked for half. */
const SECOND_RPC_WINDOW = 1500;
/** The narrowest span worth asking for. */
const SECOND_RPC_MIN_WINDOW = 200;
/** How long the second RPC may be asked in all, in seconds. */
const SECOND_RPC_SECONDS = 20;

/** What the second RPC answered, newest ledgers first, in spans it accepts. */
interface WindowedScan {
  readonly movements: Movement[];
  /** The ledgers answered completely: one run that ends at `through`. */
  readonly from: number;
  readonly through: number;
  /** The RPC's own latest ledger, which the span asked for ends at. */
  readonly latest: number;
  /** Why the read stopped before the first ledger wanted, when it did. */
  readonly stoppedBecause?: string;
}

/**
 * Read the events of a treasury from a node that refuses wide spans ("request exceeded processing
 * limit threshold"): the span is asked in windows from the newest ledger backwards, each window
 * halved when the node refuses it, under one time budget. The ledgers answered are one run ending at
 * the node's latest ledger, so the caller compares exactly those and says which they were. A node
 * that answers none of the spans is an error, the same as one that cannot be reached.
 */
async function scanInWindows(
  rpc: JsonRpc,
  treasury: string,
  passphrase: string,
  wanted: number,
): Promise<WindowedScan> {
  const health = await rpc.call<{ latestLedger: number; oldestLedger: number }>("getHealth");
  const floor = Math.max(1, wanted, health.oldestLedger);
  const deadline = Date.now() + SECOND_RPC_SECONDS * 1000;
  const movements: Movement[] = [];
  let high = health.latestLedger;
  let size = SECOND_RPC_WINDOW;
  let stoppedBecause: string | undefined;
  let lowest = health.latestLedger + 1;
  let refused: unknown;
  while (high >= floor) {
    if (Date.now() > deadline) {
      stoppedBecause = `the time allowed for it (${SECOND_RPC_SECONDS} seconds) ran out`;
      break;
    }
    const low = Math.max(floor, high - size + 1);
    try {
      const scan = await scanTreasuryEvents(rpc, treasury, passphrase, low, {
        to: high,
        attempts: 1,
        deadline,
      });
      if (scan.throughLedger < high || scan.gaps.length > 0) {
        stoppedBecause = "the RPC did not answer a whole span";
        break;
      }
      movements.push(...scan.movements);
      lowest = low;
      high = low - 1;
    } catch (e) {
      refused = e;
      const text = e instanceof Error ? e.message : String(e);
      if (/processing limit|-32001/.test(text) && size > SECOND_RPC_MIN_WINDOW) {
        size = Math.max(SECOND_RPC_MIN_WINDOW, Math.floor(size / 2));
        continue;
      }
      stoppedBecause = publicMessage(e);
      break;
    }
  }
  if (lowest > health.latestLedger) throw refused ?? new Error("the RPC answered no span");
  return {
    movements,
    from: lowest,
    through: health.latestLedger,
    latest: health.latestLedger,
    ...(stoppedBecause === undefined ? {} : { stoppedBecause }),
  };
}

/**
 * Ask a second RPC for the same events and compare them with what is stored, over the last day or
 * so: the same movements by id, and for each of them the amount, asset, kind and counterparty; and
 * the closing balance of every asset the two RPCs answered at one ledger. A difference in any of
 * these fails the check, and its sentence says which movement or balance and what each RPC said.
 */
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
    const scan = await scanInWindows(env.rpc2, reg.treasury, env.network.passphrase, start);
    const lo = scan.from;
    const hi = Math.min(scan.through, state.throughLedger);
    if (lo > hi) {
      // The second RPC holds nothing inside the range the books cover: say so now, so that an older
      // agreement with older ledgers is not left standing as if it were current.
      return store.applySync(reg.network, reg.treasury, {
        movements: [],
        throughLedger: state.throughLedger,
        crossChecks: [
          {
            id: "second-rpc",
            ok: false,
            text: `A second RPC (${hostOf(env.rpc2.url)}) was not compared this time: it holds no ledger inside the last ${WINDOW_CHECK} ledgers this check reads (${start} to ${state.throughLedger}), so no movement was compared.${
              reg.fromLedger < start
                ? ` The books' earlier ledgers (${reg.fromLedger} to ${start - 1}) were not compared either: this check reads only the last ${WINDOW_CHECK} ledgers, about a day.`
                : ""
            }`,
            checkedAt: env.now(),
            fromLedger: start,
            toLedger: state.throughLedger,
          },
        ],
        now: env.now(),
      });
    }
    const stored = await store.movementsOf(reg.network, reg.treasury, {
      limit: MAX_MOVEMENTS_PER_BOOK,
    });
    const keptAssets = new Set(stored.map((m) => m.asset));
    const compared = compareMovements(
      stored,
      scan.movements.map(movementToJson),
      { lo, hi, booksFrom: reg.fromLedger, booksThrough: state.throughLedger },
      // The books hold no transfer of an unproved token contract they did not keep, so the second
      // RPC's transfers of one are left out of the comparison too.
      (asset) =>
        !asset.startsWith("contract:") ||
        env.verifiedTokens?.has(asset.slice(9)) === true ||
        keptAssets.has(asset),
    );
    let balances: BalanceComparison = { compared: 0, skipped: 0, differing: [] };
    let balanceFailure: string | undefined;
    if (env.rpc) {
      const assets = [
        "native",
        ...new Set(stored.map((m) => m.asset).filter((a) => a !== "native")),
      ].filter((a) => provableAsset(env, a));
      try {
        // Nothing moved between two ledgers when both RPCs' records cover them and show no movement of the asset.
        const covered = Math.max(state.throughLedger, scan.through);
        const known = [...stored, ...scan.movements.map(movementToJson)];
        const quiet = (asset: AssetKey, after: number, through: number): boolean =>
          through <= covered &&
          !known.some((m) => m.asset === asset && m.ledger > after && m.ledger <= through);
        balances = await compareBalances(env, env.rpc, env.rpc2, reg.treasury, assets, quiet);
      } catch (e) {
        balanceFailure = publicMessage(e);
      }
    }
    const problems = [
      ...(compared.onlyMine > 0 || compared.onlyTheirs > 0
        ? [
            `${plural(compared.onlyMine, "movement", "movements")} only here, ${plural(compared.onlyTheirs, "movement", "movements")} only there`,
          ]
        : []),
      ...compared.differences.slice(0, MOST_DIFFERENCES_SAID),
      ...(compared.differences.length > MOST_DIFFERENCES_SAID
        ? [
            `${compared.differences.length - MOST_DIFFERENCES_SAID} more movements differ in their details`,
          ]
        : []),
      ...compared.totals.slice(0, MOST_DIFFERENCES_SAID),
      ...balances.differing,
    ];
    const ok = problems.length === 0;
    // Say which ledgers were not compared, every range of them and why: the part of the books older
    // than this check reads, the part the second RPC did not answer (it keeps no older ledgers, or the
    // time allowed ran out), and the part it had not reached.
    const notCompared: string[] = [];
    if (reg.fromLedger < start) {
      notCompared.push(
        `ledgers ${reg.fromLedger} to ${start - 1} (this check reads only the last ${WINDOW_CHECK} ledgers, about a day)`,
      );
    }
    if (lo > start) {
      notCompared.push(
        `ledgers ${start} to ${lo - 1} (${scan.stoppedBecause ?? "the second RPC keeps no older ledgers"})`,
      );
    }
    if (hi < state.throughLedger) {
      notCompared.push(
        `ledgers ${hi + 1} to ${state.throughLedger} (the second RPC had not reached them)`,
      );
    }
    for (const group of compared.skipped) notCompared.push(group);
    const partial = notCompared.length > 0 ? ` Not compared: ${notCompared.join(" and ")}.` : "";
    // How much of the books the comparison did not touch: the movements outside the compared ledgers.
    const kept = stored.filter((m) => m.source === "events");
    const outside = kept
      .filter((m) => m.ledger < lo || m.ledger > hi)
      .reduce((n, m) => n + (m.folded ?? 1), 0);
    const outsideSaid =
      outside > 0
        ? ` ${plural(outside, "movement", "movements")} of the books ${outside === 1 ? "lies" : "lie"} outside the compared ledgers and ${outside === 1 ? "was" : "were"} not compared.`
        : "";
    const nothingCompared = compared.compared === 0 && ok;
    const balanceSaid =
      balances.compared > 0
        ? `the same closing balance of ${plural(balances.compared, "asset", "assets")} at ${balances.where}`
        : `no closing balance was compared this time (${balanceFailure ? `the read failed: ${balanceFailure}` : "the two RPCs answered at different ledgers or one could not be read"})`;
    const skipped =
      ok && balances.compared > 0 && balances.skipped > 0
        ? ` ${plural(balances.skipped, "asset was", "assets were")} not compared because the two RPCs answered at different ledgers or one could not be read.`
        : "";
    check = {
      id: "second-rpc",
      ok,
      text: nothingCompared
        ? // No movement fell inside the compared ledgers: that is not an agreement about movements, and the sentence never says it is.
          `A second RPC (${hostOf(env.rpc2.url)}) answered for ledgers ${lo} to ${hi}, and no movement of this treasury fell inside them${kept.length === 0 ? " (the books hold none)" : ""}, so no movement was compared. ${
            balances.compared > 0
              ? `The only thing compared is ${balanceSaid}.`
              : `Nothing else was compared either: ${balanceSaid}.`
          }${skipped}${partial}${outsideSaid}`
        : ok
          ? `A second RPC (${hostOf(env.rpc2.url)}) returned exactly the same ${plural(compared.compared, "movement", "movements")}, with the same amounts, for ledgers ${lo} to ${hi}, and ${balanceSaid}.${skipped}${partial}${outsideSaid}`
          : `A second RPC (${hostOf(env.rpc2.url)}) differs for ledgers ${lo} to ${hi}: ${problems.join("; ")}.${partial}${outsideSaid}`,
      checkedAt: env.now(),
      fromLedger: lo,
      toLedger: hi,
    };
  } catch (e) {
    check = {
      id: "second-rpc",
      ok: false,
      text: `The second RPC could not be read (${publicMessage(e)}), so its comparison is missing.`,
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
  /**
   * Where the books came from: a pool that was shown the treasury (default), or the chain read
   * directly. Only words about the pool are said when a pool was used.
   */
  readonly source?: "pool" | "chain";
  /**
   * Token contracts the treasury has a rule for (smart treasuries). Their decimals are read from the
   * token itself, even when the token is not one whose balance is proved, so an amount of it is
   * written at its own scale. A token whose decimals cannot be read is shown at seven places and says so.
   */
  readonly ruleTokens?: ReadonlySet<string>;
}

/**
 * The statement of one registered treasury, proved against the chain as it is now. The balance is
 * read first, at the ledger the chain answers for; the books are brought up to at least that ledger;
 * only then are movements summed, up to that same ledger. The second RPC, when there is one, is
 * compared by `crossCheckSecondRpc` (movements, amounts and closing balances), and its verdict is in the notes.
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
      loaded ??= await store.movementsOf(network, treasury, { limit: MAX_MOVEMENTS_PER_BOOK });
      const assets = [
        ...new Set([
          "native",
          ...Object.keys(opts.checkpoint?.balances ?? {}),
          ...loaded.map((m) => m.asset),
        ]),
      ].filter((a) => provableAsset(env, a));
      const read = await readSmartBalances(env.rpc, env.network.passphrase, treasury, assets);
      balances = read.balances;
      decimals = read.decimals;
      const readAt = Math.max(0, ...balances.map((b) => (b.error ? 0 : b.ledger)));
      if (state.throughLedger < readAt && opts.sync !== false) {
        state = await syncBook(env, store, state);
        loaded = undefined; // the catch-up may have stored more
      }
    }
  }
  // Loaded once: reused from the smart branch when nothing was stored after it read them.
  const movements = (
    loaded ?? (await store.movementsOf(network, treasury, { limit: MAX_MOVEMENTS_PER_BOOK }))
  ).map(movementFromJson);
  // A token contract the books list needs a scale to write its amounts in. One the treasury has a rule
  // for is asked; any other that is listed without one says so, so nobody reads seven places as read.
  if (reg.kind === "smart") {
    const listed = new Set(
      [...movements.map((m) => m.asset), ...Object.keys(opts.checkpoint?.balances ?? {})].filter(
        (a) => a.startsWith("contract:"),
      ),
    );
    const unread: string[] = [];
    for (const asset of listed) {
      if (decimals[asset] !== undefined) continue;
      const token = asset.slice("contract:".length);
      if (env.rpc && opts.ruleTokens?.has(token)) {
        const d = await readTokenDecimals(env.rpc, env.network.passphrase, token);
        if (d !== undefined) {
          decimals[asset] = d;
          continue;
        }
      }
      unread.push(token);
    }
    if (unread.length > 0) {
      notes.push(
        `Decimals not read, shown as 7: ${unread.join(", ")}. An amount of ${unread.length === 1 ? "this token" : "these tokens"} is written at seven places because the token's own scale was not read; it may be wrong by a power of ten.`,
      );
    }
  }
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
  const statement = buildStatement({
    network,
    treasury,
    kind: reg.kind,
    movements,
    opening:
      opts.checkpoint ??
      (needsCheckpoint
        ? { ledger: startLedger, balances: {}, kind: "unknown" }
        : {
            ledger: startLedger,
            balances: {},
            kind: "creation",
            ...(reg.creationTx ? { creationTx: reg.creationTx } : {}),
          }),
    coverage: {
      fromLedger: reg.kind === "classic" ? 1 : reg.fromLedger,
      throughLedger: state.throughLedger,
      gaps: [
        ...state.gaps,
        // The read's own gap, when it has one at the start, already says why the opening is unknown.
        ...(needsCheckpoint && !state.gaps.some((g) => g.from <= 1)
          ? [
              {
                from: 1,
                to: Math.max(1, reg.fromLedger - 1),
                reason:
                  opts.source === "chain"
                    ? "the account's creation was not read from the chain, so its opening balance is unknown"
                    : "the treasury's creation was not shown to the pool, so its opening balance is unknown",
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
