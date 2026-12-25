import {
  type CheckFix,
  type CheckFixes,
  type CheckReport,
  type ClassicAccountInfo,
  checkAccount,
  draftCheckFixes,
  fixAsGovernArgs,
  lintRules,
  liveLintContext,
  loadClassicAccount,
  loadClassicDetails,
  readAccountRules,
  renderCheck,
  renderCheckFixes,
  signerAccountsExist,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import type { Ctx } from "../context.js";
import { payeesDirectory } from "../payees.js";
import { KEY_OPTIONS } from "../secrets.js";
import {
  classicStatus,
  readTreasuries,
  rememberTreasury,
  smartStatus,
  type TreasuryEntry,
  type TreasuryStatus,
  unreadStatus,
} from "../treasuries.js";
import type { Command } from "./command.js";
import { governClassic } from "./govern-classic.js";
import { emit } from "./shared.js";

/**
 * A classic account as the chain has it. One that does not exist is a usage error saying what that
 * leaves undone (`consequence`).
 */
export async function readClassicAccount(
  ctx: Ctx,
  address: string,
  consequence: string,
): Promise<ClassicAccountInfo> {
  try {
    return await loadClassicAccount(ctx.horizon(), address);
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404) {
      throw new UsageError(
        `${address} does not exist on the ${ctx.network.name} (it was never created, or it was merged). ${consequence}`,
      );
    }
    throw e;
  }
}

/** Read a classic account and examine it. Every ordinary signer's own account is looked up, a few at a time. */
async function checkClassicWithInfo(
  ctx: Ctx,
  address: string,
): Promise<{ info: ClassicAccountInfo; report: CheckReport }> {
  const horizon = ctx.horizon();
  const info = await readClassicAccount(ctx, address, "There is nothing to examine.");
  const exists = await signerAccountsExist(horizon, info);
  return { info, report: checkAccount(info, exists, await loadClassicDetails(horizon, address)) };
}

async function checkClassic(ctx: Ctx, address: string): Promise<CheckReport> {
  return (await checkClassicWithInfo(ctx, address)).report;
}

/** A fix as `--json` carries it: plain data, no transaction objects. */
function fixJson(f: CheckFix): Record<string, unknown> {
  return {
    ...(f.number === undefined ? {} : { number: f.number }),
    kind: f.kind,
    status: f.status,
    title: f.title,
    clears: f.clears,
    remains: f.remains,
    steps: f.steps,
    why: f.why,
    reasons: f.reasons,
    combinable: f.combinable,
    ...(f.plan ? { thresholdsAfter: f.plan.after.thresholds } : {}),
  };
}

const fixesJson = (f: CheckFixes): Record<string, unknown> => ({
  fixes: f.fixes.map(fixJson),
  ...(f.all ? { all: fixJson(f.all) } : {}),
  needsPerson: f.needsPerson,
});

/**
 * `carried check G... --fix [N|all]`: list the fixes, or draft one as a governance proposal through
 * `carried govern classic` (its lockout check, its slot and impact preview, its typed confirmation).
 */
async function runFix(
  args: Parameters<Command["run"]>[0],
  ctx: Ctx,
  address: string,
): Promise<number> {
  if (ctx.network.name !== "testnet") {
    throw new UsageError(
      `--fix is not available on the ${ctx.network.name}: the product only signs and posts on the test network, and mainnet is read only. The plain check works there: carried check ${address} --network ${ctx.network.name}`,
    );
  }
  const { info, report } = await checkClassicWithInfo(ctx, address);
  const fixes = draftCheckFixes(info, report);
  const pick = args.positionals[1];
  if (pick === undefined) {
    emit(ctx, `${renderCheck(report)}\n\nFixes:\n\n${renderCheckFixes(fixes)}\n`, {
      account: address,
      network: ctx.network.name,
      ...fixesJson(fixes),
    });
    return 0;
  }
  let chosen: CheckFix | undefined;
  if (pick === "all") chosen = fixes.all ?? (fixes.fixes.length === 1 ? fixes.fixes[0] : undefined);
  else if (/^\d+$/.test(pick)) chosen = fixes.fixes.find((f) => f.number === Number(pick));
  if (!chosen) {
    throw new UsageError(
      `There is no fix "${pick}". ${
        fixes.fixes.length === 0 && !fixes.all
          ? "No fix can be drafted for this account."
          : `Choose ${fixes.fixes.map((f) => f.number).join(", ")}${fixes.all ? " or all" : ""}: carried check ${address} --fix lists them.`
      }`,
    );
  }
  if (chosen.status === "refused") {
    throw new Error(
      `Refused, nothing was created: "${chosen.title}" would lock or break the account:\n${chosen.reasons.map((r) => `  - ${r}`).join("\n")}`,
    );
  }
  ctx.io.err(
    `Fix ${chosen.number ?? "all"}: ${chosen.title}\n${chosen.steps.map((s) => `  ${s}`).join("\n")}\n  Why: ${chosen.why}\n`,
  );
  const o = { ...args.options };
  delete o.fix;
  return governClassic.run(
    {
      positionals: [address],
      options: {
        ...o,
        ...fixAsGovernArgs(chosen.change),
        label: (o.label as string | undefined) ?? `check fix (${chosen.kind})`,
      },
    },
    ctx,
  );
}

export const check: Command = {
  name: "check",
  summary:
    "Read an account from the chain and say in plain words who controls it and what is risky",
  usage:
    "carried check <address> [--network testnet|mainnet]\n       carried check <classic address> --fix [N|all] [--dry-run] [--key NAME] [--expect CHANGEID]",
  description:
    "Read only: it signs nothing and needs no key, on the test network or on mainnet. For a classic account it lists every signer with its weight, what each threshold takes (the fewest signers that reach it), and findings that are plain arithmetic on those numbers: one key that meets a threshold alone, the account's own key still counting, total weight below a threshold so signers can never change, a signer whose own account does not exist, and how few signers can use up the account's next sequence number. For a smart account on the test network it lists the context rules and their lint findings. --fix (classic accounts, test network only) lists the findings that can be fixed, each with its exact change in words and why those numbers; --fix N (or --fix all, which combines the fixes that go together into one transaction) drafts that fix as a governance proposal through carried govern classic: the lockout check (a fix that would lock the account is refused with the reason), the sequence number it takes, which open proposals it ends, and who must approve; then the signers approve and execute it like any proposal. Each fix lists what it clears and what the check still shows after it (re-read from the account as the fix would leave it). A finding with no safe automatic fix is named as needing a person (for example: add a signer first, or a signer whose own account does not exist: remove it with carried govern classic --remove-signer). --dry-run shows the preview and posts nothing. Governance rules apply: --yes is refused and the change id is typed on a terminal, or named with --expect.",
  positionals: [
    { name: "address", help: "a G address (classic account) or a C address (smart account)" },
  ],
  maxPositionals: 2,
  options: {
    fix: {
      type: "boolean",
      help: "classic accounts, test network: list the fixable findings; add a number (or all) to draft that fix as a governance proposal",
    },
    "dry-run": {
      type: "boolean",
      help: "with --fix N: show the whole preview and create nothing; no key is needed",
    },
    label: { type: "string", value: "TEXT", help: "with --fix N: a label shown to signers" },
    fee: {
      type: "string",
      value: "STROOPS",
      help: "with --fix N: the fee per operation, as for govern classic; the change id includes it, so a script that reads the id from --dry-run pins it",
    },
    "after-open": {
      type: "boolean",
      help: "with --fix N: build on the sequence numbers after the open proposals' (kills none)",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried check GABC...",
    "carried check GABC... --network mainnet --json",
    "carried check GABC... --fix",
    "carried check GABC... --fix 1 --dry-run",
    "carried check GABC... --fix all --key ops --expect CHANGEID",
  ],
  async run(args, ctx) {
    const address = args.positionals[0];
    if (!address) throw new UsageError("Give the account's address.");
    const fixing = args.options.fix === true;
    if (!fixing && args.positionals.length > 1) {
      throw new UsageError(`Unexpected "${args.positionals[1]}". A fix number goes with --fix.`);
    }
    if (fixing) {
      if (!StrKey.isValidEd25519PublicKey(address)) {
        throw new UsageError(
          "--fix works on a classic account (a G address). A smart treasury's rules are changed with carried govern.",
        );
      }
      return runFix(args, ctx, address);
    }
    if (StrKey.isValidEd25519PublicKey(address)) {
      const { info, report: r } = await checkClassicWithInfo(ctx, address);
      const fixable =
        ctx.network.name === "testnet"
          ? draftCheckFixes(info, r).fixes.filter((f) => f.status === "ready").length
          : 0;
      emit(
        ctx,
        `${renderCheck(r)}${fixable > 0 ? `\n\n${fixable} finding${fixable === 1 ? "" : "s"} can be fixed: carried check ${address} --fix` : ""}\n`,
        { ...r, network: ctx.network.name, fixable },
      );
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

export const treasuryAdd: Command = {
  name: "treasury add",
  summary:
    "Add a treasury by its address: the check is the first thing shown, then it is remembered here",
  usage: "carried treasury add <address> [--name NAME] [--yes]",
  description:
    "Reads the account, prints its check, and after you confirm remembers the address (and a name that stays on this machine) in your configuration directory. The pool is told nothing. A treasury is never trusted for being on the list: every proposal is still verified from its raw data.",
  positionals: [{ name: "address", help: "the treasury: a G address or a C address" }],
  options: {
    name: { type: "string", value: "NAME", help: "a name for it, kept only on this machine" },
    yes: { type: "boolean", help: "do not ask for confirmation" },
    "payees-dir": {
      type: "string",
      value: "DIR",
      help: "where local data is kept (the payee books and the list of treasuries)",
    },
  },
  examples: ["carried treasury add GABC... --name payroll"],
  async run(args, ctx) {
    const address = args.positionals[0];
    if (!address) throw new UsageError("Give the treasury's address.");
    const code = await check.run({ positionals: [address], options: {} }, ctx);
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
    rememberTreasury(dir, {
      network: ctx.network.name,
      address,
      ...(args.options.name ? { name: args.options.name as string } : {}),
      added: ctx.now(),
    });
    emit(ctx, `Saved ${address} (${ctx.network.name}).`, {
      saved: address,
      network: ctx.network.name,
    });
    return code;
  },
};

/** What the chain says about one remembered treasury; any failure is a plain note, never an error. */
async function statusOf(ctx: Ctx, t: TreasuryEntry): Promise<TreasuryStatus> {
  if (ctx.offline) return unreadStatus("not checked: offline");
  if (t.network !== ctx.network.name) {
    return unreadStatus(
      `not checked: it is a ${t.network} treasury (run with --network ${t.network})`,
    );
  }
  try {
    if (StrKey.isValidContract(t.address)) {
      if (t.network !== "testnet")
        return unreadStatus("not checked: smart accounts are read on the test network only");
      const rules = await readAccountRules(
        ctx.rpc(),
        ctx.network,
        TESTNET_POLICIES,
        t.address,
        TESTNET_READ_SOURCE,
      );
      return smartStatus(
        t.address,
        lintRules(rules, await liveLintContext(ctx.rpc(), t.address, rules)),
      );
    }
    return classicStatus((await checkClassic(ctx, t.address)).findings);
  } catch (e) {
    return unreadStatus(`not checked: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export const treasuryList: Command = {
  name: "treasury list",
  summary: "List the treasuries remembered on this machine, and mark any that is not safe to fund",
  usage: "carried treasury list [--network testnet|mainnet]",
  description:
    "Prints the treasuries remembered on this machine. For each one on the network in use it also reads the chain (skipped with --offline, or with a plain note when it cannot be read): a smart treasury whose setup rule 0 still stands (the state treasury create leaves for a handover), or whose rules carry an error finding, is marked NOT SAFE TO FUND with the command that removes the rule or the reason; a classic account with a critical finding in its check is marked with that finding. --json adds safeToFund (true, false, or null when not read) and the findings.",
  positionals: [],
  options: {
    "payees-dir": {
      type: "string",
      value: "DIR",
      help: "where local data is kept (the payee books and the list of treasuries)",
    },
  },
  examples: ["carried treasury list", "carried treasury list --offline"],
  async run(args, ctx) {
    const list = readTreasuries(payeesDirectory(args.options["payees-dir"] as string | undefined));
    if (list.length === 0) {
      emit(ctx, "No treasuries yet. Add one with: carried treasury add ADDRESS", {
        treasuries: [],
      });
      return 0;
    }
    const rows: { entry: TreasuryEntry; status: TreasuryStatus }[] = [];
    for (const entry of list) rows.push({ entry, status: await statusOf(ctx, entry) });
    emit(
      ctx,
      rows
        .map(({ entry: t, status }) =>
          [
            `${t.network.padEnd(8)} ${t.address}${t.name ? `  ${t.name}` : ""}`,
            ...(status.mark ? [`         ${status.mark}`] : []),
            ...(status.note ? [`         (${status.note})`] : []),
          ].join("\n"),
        )
        .join("\n"),
      {
        treasuries: rows.map(({ entry, status }) => ({
          ...entry,
          safeToFund: status.safeToFund,
          findings: status.findings,
          ...(status.note ? { note: status.note } : {}),
        })),
      },
    );
    return 0;
  },
};
