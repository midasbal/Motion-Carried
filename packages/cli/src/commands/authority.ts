import {
  type AuthorityInput,
  buildAuthorityMap,
  liveLintContext,
  type RuleView,
  readSmartState,
  readTokenUnits,
  renderAuthorityMap,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  type TokenUnits,
  tokensNamed,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { type Ctx, NATIVE_UNITS } from "../context.js";
import { keysDirectory, namesByAddress } from "../keystore.js";
import { KEY_OPTIONS } from "../secrets.js";
import { readClassicAccount } from "./check.js";
import type { Command } from "./command.js";
import { labeller } from "./govern.js";
import { resolveSubject } from "./rent-shared.js";
import { emit } from "./shared.js";

/** What a treasury's rules cannot tell, said in the help of both commands. */
export const LIMITS_HELP =
  "What it cannot tell: the map reads what the chain says about who can sign, not who holds which key. One person holding two keys is flagged only where the existing one-person check can see it (the same key standing for two slots of one rule); two unrelated keys held by one person are not seen. A delegated signer is another account: how that account approves or recovers is not inspected. A policy this product does not recognise is shown as unknown, never guessed.";

export const READ_OPTIONS = {
  "keys-dir": KEY_OPTIONS["keys-dir"],
  "payees-dir": {
    type: "string",
    value: "DIR",
    help: "where local data is kept (the treasury list, for treasury names)",
  },
} as const;

/** A treasury as the chain has it, ready for the map and the drill. */
export interface AuthorityRead {
  readonly input: AuthorityInput;
  readonly address: string;
  readonly keysDir: string;
}

/** The units to write spending limits in: the network's own asset and the tokens the rules name, read from the chain. */
async function unitsOf(ctx: Ctx, rules: readonly RuleView[]): Promise<TokenUnits> {
  try {
    const read = await readTokenUnits(
      ctx.rpc(),
      ctx.network,
      TESTNET_READ_SOURCE,
      tokensNamed([], rules),
    );
    return { ...NATIVE_UNITS, ...read.units };
  } catch {
    // an amount is then written in base units
    return NATIVE_UNITS;
  }
}

/** Read the treasury the person named: a G or C address, or a saved name. Nothing is signed or sent. */
export async function readAuthority(
  ctx: Ctx,
  text: string | undefined,
  o: Record<string, unknown>,
): Promise<AuthorityRead> {
  const subject = resolveSubject(ctx, text, o);
  const keysDir = keysDirectory(o["keys-dir"] as string | undefined);
  if (subject.classic) {
    const account = await readClassicAccount(ctx, subject.address, "There are no signers to map.");
    const names = namesByAddress(keysDir);
    const labelOf = (key: string): string => (names.has(key) ? `${names.get(key)} ${key}` : key);
    return { input: { kind: "classic", account, labelOf }, address: subject.address, keysDir };
  }
  if (ctx.network.name !== "testnet") {
    throw new UsageError(
      "A smart treasury is read on the test network only: the product has no registry of policy contracts on mainnet. A classic account (G address) can be mapped on either.",
    );
  }
  const state = await readSmartState(
    ctx.rpc(),
    ctx.network,
    subject.address,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    { units: NATIVE_UNITS, horizon: ctx.horizon() },
  );
  const lint = await liveLintContext(ctx.rpc(), subject.address, state.rules);
  return {
    input: {
      kind: "smart",
      account: subject.address,
      state: { ...state, units: await unitsOf(ctx, state.rules) },
      batchContracts: lint.batchContracts ?? [],
      label: labeller(keysDir, new Map()),
    },
    address: subject.address,
    keysDir,
  };
}

export const authority: Command = {
  name: "authority",
  summary: "Who can do what on a treasury: the rules, the signers, and what each key means",
  usage: "carried authority <treasury> [--network testnet|mainnet] [--json]",
  description: [
    "Read only: it signs nothing and sends nothing, needs no key and does not use the pool, on the test network or (for a classic account) on mainnet.",
    "A smart treasury: each context rule in turn with what it covers, until when it is valid (and EXPIRED when it is), what it needs, its signers with their weights and its spending limit and period; a policy this product does not recognise is shown as unknown and its signers are never counted. A classic account: the three thresholds, the operations under each, and the signers with their weights.",
    "Then what your team can do: for each capability (move each token and up to what limit, change rules or signers, anything else a rule allows) the fewest signers it takes, the smallest groups of signers that can do it, the single keys that can do it alone, and the single keys whose loss alone stops it. A closing block lists every single key that can do something alone and every single key whose loss stops something. A signer is written as key N in those lines, and written out once in the list at the top.",
    "The arithmetic is the one the lockout check, the govern planner and the one-person check already use. For the loss of keys, and what to do about it, see carried drill.",
    LIMITS_HELP,
  ].join("\n\n"),
  positionals: [
    {
      name: "treasury",
      help: "a smart treasury (C address), a classic account (G address), or a saved name",
    },
  ],
  options: READ_OPTIONS,
  examples: [
    "carried authority CABC...",
    "carried authority payroll --json",
    "carried authority GABC... --network mainnet",
  ],
  async run(args, ctx) {
    if (args.positionals.length > 1) {
      throw new UsageError(`Unexpected "${args.positionals[1]}". Give one treasury.`);
    }
    const read = await readAuthority(ctx, args.positionals[0], args.options);
    const map = buildAuthorityMap(read.input);
    emit(ctx, `${renderAuthorityMap(map, ctx.network.name)}\n`, {
      network: ctx.network.name,
      ...map,
    });
    return 0;
  },
};
