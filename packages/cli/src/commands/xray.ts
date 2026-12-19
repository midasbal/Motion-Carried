import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  lintRules,
  liveLintContext,
  loadClassicAccount,
  loadClassicDetails,
  readAccountRules,
  renderXray,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  type XrayReport,
  xrayAccount,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { confirmAction } from "../confirm.js";
import type { Ctx } from "../context.js";
import { replaceAtomically } from "../files.js";
import { payeesDirectory } from "../payees.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

/** Read a classic account and examine it. Every ordinary signer's own account is looked up, a few at a time. */
async function xrayClassic(ctx: Ctx, address: string): Promise<XrayReport> {
  const horizon = ctx.horizon();
  let info: Awaited<ReturnType<typeof loadClassicAccount>>;
  try {
    info = await loadClassicAccount(horizon, address);
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404) {
      throw new UsageError(
        `${address} does not exist on the ${ctx.network.name} (it was never created, or it was merged). There is nothing to examine.`,
      );
    }
    throw e;
  }
  const keys = info.signers.filter((s) => s.type === "ed25519_public_key" && s.key !== info.id);
  const exists: Record<string, boolean> = {};
  for (let i = 0; i < keys.length; i += 8) {
    await Promise.all(
      keys.slice(i, i + 8).map(async (s) => {
        try {
          await horizon.loadAccount(s.key);
          exists[s.key] = true;
        } catch (e) {
          if ((e as { response?: { status?: number } }).response?.status === 404)
            exists[s.key] = false;
        }
      }),
    );
  }
  return xrayAccount(info, exists, await loadClassicDetails(horizon, address));
}

export const xray: Command = {
  name: "xray",
  summary:
    "Read an account from the chain and say in plain words who controls it and what is risky",
  usage: "carried xray <address> [--network testnet|mainnet]",
  description:
    "Read only: it signs nothing and needs no key, on the test network or on mainnet. For a classic account it lists every signer with its weight, what each threshold takes (the fewest signers that reach it), and findings that are plain arithmetic on those numbers: one key that meets a threshold alone, the account's own key still counting, total weight below a threshold so signers can never change, a signer whose own account does not exist, and how few signers can use up the account's next sequence number. For a smart account on the test network it lists the context rules and their lint findings.",
  positionals: [
    { name: "address", help: "a G address (classic account) or a C address (smart account)" },
  ],
  options: {},
  examples: ["carried xray GABC...", "carried xray GABC... --network mainnet --json"],
  async run(args, ctx) {
    const address = args.positionals[0];
    if (!address) throw new UsageError("Give the account's address.");
    if (StrKey.isValidEd25519PublicKey(address)) {
      const r = await xrayClassic(ctx, address);
      emit(ctx, `${renderXray(r)}\n`, { ...r, network: ctx.network.name });
      return 0;
    }
    if (StrKey.isValidContract(address)) {
      if (ctx.network.name !== "testnet") {
        throw new UsageError(
          "Smart accounts are only read on the test network: the product has no registry on mainnet. A classic account (G address) can be examined on either.",
        );
      }
      const rules = await readAccountRules(
        ctx.rpc(),
        ctx.network,
        TESTNET_POLICIES,
        address,
        TESTNET_READ_SOURCE,
      );
      const findings = lintRules(rules, await liveLintContext(ctx.rpc(), address, rules));
      const lines = [
        `Smart account ${address}`,
        "",
        `${rules.length} context rule${rules.length === 1 ? "" : "s"}:`,
        ...rules.map(
          (r) =>
            `  rule ${r.id} "${r.name}": ${r.signers.length} signer${r.signers.length === 1 ? "" : "s"}, ${r.policies.length} polic${r.policies.length === 1 ? "y" : "ies"}`,
        ),
        "",
        findings.length === 0 ? "Findings: none." : "Findings:",
        ...findings.map((f) => `  ${f.severity.toUpperCase().padEnd(7)} ${f.message}`),
      ];
      emit(ctx, `${lines.join("\n")}\n`, {
        account: address,
        network: ctx.network.name,
        rules: rules.map((r) => ({
          id: r.id,
          name: r.name,
          signers: r.signers.length,
          policies: r.policies.length,
        })),
        findings,
      });
      return 0;
    }
    throw new UsageError(`"${address}" is not a G address or a C address.`);
  },
};

// -------------------------------------------------------------- treasuries this person works with

interface TreasuryEntry {
  readonly network: string;
  readonly address: string;
  readonly name?: string;
  readonly added: number;
}
const file = (dir: string): string => join(dir, "..", "treasuries.json");

function readList(dir: string): TreasuryEntry[] {
  const f = file(dir);
  if (!existsSync(f)) return [];
  const j = JSON.parse(readFileSync(f, "utf8")) as { treasuries?: TreasuryEntry[] };
  return j.treasuries ?? [];
}

export const treasuryAdd: Command = {
  name: "treasury add",
  summary:
    "Add a treasury by its address: the X-ray is the first thing shown, then it is remembered here",
  usage: "carried treasury add <address> [--name NAME] [--yes]",
  description:
    "Reads the account, prints its X-ray, and after you confirm remembers the address (and a name that stays on this machine) in your configuration directory. The pool is told nothing. A treasury is never trusted for being on the list: every proposal is still verified from its raw data.",
  positionals: [{ name: "address", help: "the treasury: a G address or a C address" }],
  options: {
    name: { type: "string", value: "NAME", help: "a name for it, kept only on this machine" },
    yes: { type: "boolean", help: "do not ask for confirmation" },
    "payees-dir": {
      type: "string",
      value: "DIR",
      help: "where local data is kept (its parent holds the list)",
    },
  },
  examples: ["carried treasury add GABC... --name payroll"],
  async run(args, ctx) {
    const address = args.positionals[0];
    if (!address) throw new UsageError("Give the treasury's address.");
    const code = await xray.run({ positionals: [address], options: {} }, ctx);
    await confirmAction(
      {
        verb: "save",
        token: address.slice(0, 12),
        governance: false,
        question: `Remember ${address} on this machine?`,
      },
      { yes: args.options.yes === true },
      ctx.io,
    );
    const dir = payeesDirectory(args.options["payees-dir"] as string | undefined);
    const list = readList(dir).filter(
      (t) => !(t.address === address && t.network === ctx.network.name),
    );
    list.push({
      network: ctx.network.name,
      address,
      ...(args.options.name ? { name: args.options.name as string } : {}),
      added: ctx.now(),
    });
    mkdirSync(join(dir, ".."), { recursive: true, mode: 0o700 });
    replaceAtomically(file(dir), `${JSON.stringify({ treasuries: list }, null, 2)}\n`);
    emit(ctx, `Saved ${address} (${ctx.network.name}).`, {
      saved: address,
      network: ctx.network.name,
    });
    return code;
  },
};

export const treasuryList: Command = {
  name: "treasury list",
  summary: "List the treasuries remembered on this machine",
  usage: "carried treasury list",
  positionals: [],
  options: {
    "payees-dir": {
      type: "string",
      value: "DIR",
      help: "where local data is kept (its parent holds the list)",
    },
  },
  examples: ["carried treasury list"],
  async run(args, ctx) {
    const list = readList(payeesDirectory(args.options["payees-dir"] as string | undefined));
    emit(
      ctx,
      list.length === 0
        ? "No treasuries yet. Add one with: carried treasury add ADDRESS"
        : list
            .map((t) => `${t.network.padEnd(8)} ${t.address}${t.name ? `  ${t.name}` : ""}`)
            .join("\n"),
      { treasuries: list },
    );
    return 0;
  },
};
