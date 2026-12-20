import {
  classicHealth,
  contractHealth,
  DEFAULT_HORIZON_DAYS,
  healthJson,
  RentRefused,
  renderClassicHealth,
  renderHealth,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import type { Command } from "./command.js";
import {
  daysOption,
  RENT_OPTIONS,
  resolveSubject,
  serverFor,
  tokensToCheck,
} from "./rent-shared.js";
import { emit } from "./shared.js";

export const health: Command = {
  name: "health",
  summary:
    "How long a treasury's contracts will live, what extending and restoring cost, in one screen",
  usage: "carried health <treasury> [--days N] [--rpc URL] [--network testnet|mainnet]",
  description: [
    "Read only: it signs nothing and needs no key, on the test network or on mainnet. A smart treasury's contracts and their stored data have rent: when an entry's time to live runs out it is archived and nothing that needs it works until someone restores it.",
    "This lists the entries the treasury depends on: its own instance and code, each policy and signature verifier its rules use, the batch contract when a rule covers it, each token's instance (and code when it has one), the treasury's own balance entry in each token it holds, and the stored data a read touches. Each shows its time to live in ledgers and days (a day is 17,280 ledgers), its state (live, expiring soon with under 30 days left, archived) and whether the code is still the pinned one.",
    "The balance entries are looked for in the native asset, the tokens a rule covers and the tokens you name with --token (or the ones the pool's books show, with --pool-tokens): a smart treasury's tokens are not listed on the chain, so a token that is not named is not checked, and the verdict says which were.",
    "The first line is the verdict: healthy for the entries listed, needs extending by a date, archived and needs restoring, or incomplete when something could not be read. The prices come next, from simulation and before anything else: what extending to the horizon (--days, default 90) and restoring anything archived would cost. Then the entries, the rules that end or have ended, and the pinned-code check.",
    "Any contract address works: its own instance and code are the entries. A classic account has no rent: it shows its reserve and subentries instead. Mainnet reads need --rpc URL (there is no default provider); the RPC is asked which network it serves and refused if it is not the one named. A smart treasury on mainnet has not been exercised: its policies are shown as unknown kinds, because the product's registry of policy contracts is a testnet one.",
  ].join("\n\n"),
  positionals: [
    {
      name: "treasury",
      help: "a smart treasury or any contract (C address), a classic account (G address), or a saved name",
    },
  ],
  options: {
    days: {
      type: "number",
      value: "N",
      help: `price the extension to N days from now (default ${DEFAULT_HORIZON_DAYS}; a horizon beyond the network's maximum is refused with the maximum named)`,
    },
    ...RENT_OPTIONS,
  },
  examples: [
    "carried health CABC...",
    "carried health payroll --days 120",
    "carried health GABC... --network mainnet",
    "carried health CABC... --network mainnet --rpc https://mainnet.sorobanrpc.com --json",
  ],
  async run(args, ctx) {
    if (args.positionals.length > 1) {
      throw new UsageError(`Unexpected "${args.positionals[1]}". Give one treasury.`);
    }
    if (ctx.offline)
      throw new UsageError("carried health reads the chain and cannot run with --offline.");
    const o = args.options as Record<string, unknown>;
    const subject = resolveSubject(ctx, args.positionals[0], o);
    const days = daysOption(o, DEFAULT_HORIZON_DAYS);
    if (subject.classic) {
      let h: Awaited<ReturnType<typeof classicHealth>>;
      try {
        h = await classicHealth(ctx.horizon(), ctx.network, subject.address);
      } catch (e) {
        if ((e as { response?: { status?: number } }).response?.status === 404) {
          throw new UsageError(
            `${subject.address} does not exist on the ${ctx.network.name} (it was never created, or it was merged), so it has no reserve to show.`,
          );
        }
        throw e;
      }
      emit(ctx, `${renderClassicHealth(h)}\n`, healthJson(h) as Record<string, unknown>);
      return 0;
    }
    const server = await serverFor(ctx, o);
    const tokens = await tokensToCheck(ctx, o, subject.address);
    try {
      const h = await contractHealth(server, ctx.network, subject.address, { days, tokens });
      emit(ctx, `${renderHealth(h)}\n`, healthJson(h) as Record<string, unknown>);
    } catch (e) {
      if (e instanceof RentRefused) throw new UsageError(e.message);
      throw e;
    }
    return 0;
  },
};
