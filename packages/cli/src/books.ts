import { readFileSync } from "node:fs";
import {
  type Opening,
  ReadRefused,
  readAccountRules,
  readClassicBalances,
  readSmartBalances,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import {
  type BooksEnv,
  BooksNotKept,
  type LoadedBooks,
  loadBooks as loadBooksFrom,
  openBooksEnv,
} from "@motion-carried/indexer";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import { chainReaders } from "./commands/shared.js";
import type { Ctx } from "./context.js";
import { knownPayees } from "./payout.js";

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

/** The time limit of a read from this computer, in seconds. */
function readSeconds(o: Opts): number {
  const given = o.timeout as number | undefined;
  if (given !== undefined && !(given > 0)) {
    throw new UsageError("--timeout is a number of seconds above zero.");
  }
  return given ?? DEFAULT_READ_SECONDS;
}

/**
 * What the books read through. An RPC named with --rpc is the person's own choice, so it is asked
 * which network it serves first and refused when that is not the one in use.
 */
export const booksEnv = (ctx: Ctx, o: Opts): Promise<BooksEnv> =>
  openBooksEnv(ctx.network, ctx.now, o.rpc as string | undefined);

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
  const seconds = readSeconds(o);
  try {
    return await loadBooksFrom(env, treasury, {
      readers: chainReaders(ctx),
      seconds,
      ...(ctx.network.name === "testnet"
        ? { pool: { client: ctx.client(false), url: ctx.poolUrl() } }
        : {}),
      ...(o.direct === true ? { direct: true } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(typeof o["creation-tx"] === "string" ? { creationTx: o["creation-tx"] } : {}),
      ...(typeof o["from-ledger"] === "number" ? { fromLedger: o["from-ledger"] } : {}),
      stoppedAdvice: `Run it again with a longer --timeout (for example --timeout ${seconds * 5}); every run reads from the start.`,
      progress: (through, chain) => {
        if (!ctx.json) ctx.io.err(`Read through ledger ${through} of ${chain}...\n`);
      },
      approvers: o["no-approvers"] !== true,
      ...(smart
        ? {
            rules: () =>
              readAccountRules(
                ctx.rpc(),
                ctx.network,
                TESTNET_POLICIES,
                treasury,
                TESTNET_READ_SOURCE,
              ),
          }
        : {}),
      knownPayees: () => knownPayees(ctx, treasury, smart ? "smart" : "classic"),
    });
  } catch (e) {
    if (e instanceof BooksNotKept) {
      throw new UsageError(
        `The pool keeps no books for this treasury yet. Ask it to with: carried treasury register ${treasury}${e.smart ? " (add --creation-tx HASH if it was just created, so its opening can be verified)" : ""}`,
      );
    }
    if (e instanceof ReadRefused) throw new UsageError(e.message);
    throw e;
  }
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
