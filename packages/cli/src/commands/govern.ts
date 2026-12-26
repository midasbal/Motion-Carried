import {
  classicSignerCheck,
  composeAddSigner,
  composeExpiry,
  composeLimit,
  composeRemoveRule,
  composeRemoveSigner,
  composeThreshold,
  changeIdOf as coreChangeIdOf,
  ruleByToken as coreRuleByToken,
  rulesFrom as coreRulesFrom,
  thresholdOps as coreThresholdOps,
  wholeTeamRules as coreWholeTeamRules,
  defaultGovernLabel,
  draftGovernanceProposal,
  draftOf,
  type GovernEnv,
  type GovernOp,
  GovernRefused,
  type GovernRunBase,
  governCallsText,
  governPreviewLines,
  governReasons,
  type PlannedGovernance,
  plain,
  planGovernanceChange,
  readContractDecimals,
  type SignerRef,
  type SmartGovernPlan,
  signerId,
  signerLabeller,
  signProposer,
  statusWords,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import type { Ctx } from "../context.js";
import { usage } from "../input.js";
import { keysDirectory, namesByAddress } from "../keystore.js";
import { payeeGate } from "../payout.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import { parseSignerSpec } from "../signer-spec.js";
import type { Command } from "./command.js";
import { emit, parseAmount, showAndConfirm } from "./shared.js";

// ---------------------------------------------------------------- shared pieces

const RULE_HELP =
  "a rule, by its name or its number (carried check TREASURY lists them); repeat for several";

export const COMMON = {
  label: { type: "string", value: "TEXT", help: "a label shown to signers" },
  via: {
    type: "number",
    value: "RULE",
    help: "the rule that authorizes the change (default: the governance rule)",
  },
  "dry-run": {
    type: "boolean",
    help: "print the plan, the findings and the impact on open proposals, and create nothing (needs no key)",
  },
  ...KEY_OPTIONS,
  ...CONFIRM_OPTIONS,
} as const;

export const NOTE =
  "It is a governance proposal: it is posted to the pool, the signers approve it with carried approve, and it runs with carried execute, one transaction per call, in order. Before anything is created it prints the rules now and after, the state after every call, the findings, and what the change does to each open proposal of the treasury; a change that would lock the treasury is refused, and one that leaves governance one lost key from being frozen is CRITICAL (--yes and --expect are refused: the change id is typed on a terminal). The change id is a digest of the treasury and the calls; a script reads it from --dry-run --json and names it with --expect. The preview is read from the chain as it is now, and is advice: approvals and execution are checked again against the chain then.";

export function treasuryOf(ctx: Ctx, text: string | undefined): string {
  if (!text || !StrKey.isValidContract(text)) {
    throw new UsageError("Give the smart treasury's address (a C address) first.");
  }
  if (ctx.network.name !== "testnet") {
    throw new UsageError(
      "A smart treasury is changed on the test network only: the product has no registry on mainnet.",
    );
  }
  return text;
}

/** A rule by name or number, refused when it is unknown or the name is ambiguous. */
export const ruleByToken = usage(coreRuleByToken);

export const rulesFrom = usage(coreRulesFrom);

/** `--threshold RULE=N`, repeatable: the approvals a rule needs after the change. */
export const thresholdOps = usage(coreThresholdOps);

/** The signers a person named: keystore names, ed25519:G..., delegated:G... and --signer-classic G.... */
export function signersFrom(
  o: Record<string, unknown>,
  keysDir: string,
): { refs: SignerRef[]; names: Map<string, string> } {
  const refs: SignerRef[] = [];
  const names = new Map<string, string>();
  for (const text of (o.signer as string[] | undefined) ?? []) {
    const spec = parseSignerSpec(text, keysDir);
    refs.push(spec.ref);
    if (spec.keyName) names.set(signerId(spec.ref), spec.keyName);
  }
  for (const g of (o["signer-classic"] as string[] | undefined) ?? []) {
    usage(classicSignerCheck)(g);
    refs.push(parseSignerSpec(`delegated:${g}`, keysDir).ref);
  }
  if (refs.length === 0) {
    throw new UsageError(
      "Name the signer: --signer NAME (a key in your keystore), --signer ed25519:G... (someone else's key), --signer delegated:G... or --signer-classic G... (a multisig account).",
    );
  }
  return { refs, names };
}

/** How a signer is written on the screen: the whole address, and the keystore name when this machine has the key. */
export function labeller(keysDir: string, named: ReadonlyMap<string, string>) {
  return signerLabeller(namesByAddress(keysDir), named);
}

/** The id of a change before any proposal exists: what a person types to confirm (core's). */
export const changeIdOf = coreChangeIdOf;

/** JSON for a plan: amounts as text, keys as hex. */
function planJson(plan: SmartGovernPlan): unknown {
  return JSON.parse(
    JSON.stringify(plan, (_k, v: unknown) =>
      typeof v === "bigint"
        ? v.toString()
        : v instanceof Uint8Array
          ? Buffer.from(v).toString("hex")
          : v,
    ),
  );
}

export interface GovernRun extends GovernRunBase {
  readonly keysDir: string;
}

/** What core's planning and drafting need from this command: the chain, the pool, the clock. */
export const governEnv = (ctx: Ctx): GovernEnv => ({
  server: ctx.rpc(),
  horizon: ctx.horizon(),
  network: ctx.network,
  client: () => ctx.client(false),
  now: () => ctx.now(),
});

export type BuildOps = (run: GovernRun) => Promise<GovernOp[]> | GovernOp[];

/** One run of every govern command: read, plan, print, confirm, draft, post. */
export async function runGovern(
  ctx: Ctx,
  args: { positionals: string[]; options: Record<string, unknown> },
  verb: string,
  build: BuildOps,
): Promise<number> {
  const o = args.options;
  const treasury = treasuryOf(ctx, args.positionals[0]);
  const keysDir = keysDirectory(o["keys-dir"] as string | undefined);
  const env = governEnv(ctx);
  let planned: PlannedGovernance;
  try {
    planned = await planGovernanceChange(env, {
      treasury,
      build: (base) => build({ ...base, keysDir }),
      ...(o.via !== undefined ? { via: o.via as number } : {}),
      labelOf: (named) => labeller(keysDir, named),
      onLifetimeAdvice: (text) => ctx.io.err(`${text}\n\n`),
    });
  } catch (e) {
    if (e instanceof GovernRefused) throw new UsageError(e.message);
    throw e;
  }
  const { plan, changeId } = planned;
  const preview = [
    ...governPreviewLines(planned),
    "",
    plain(
      `Change id ${changeId}: type it to confirm on a terminal; a script names it with --expect ${changeId}.`,
      { keep: " " },
    ),
  ];
  if (o["dry-run"] === true) {
    emit(ctx, `${preview.join("\n")}\n\nDry run: nothing was created.`, {
      treasury,
      dryRun: true,
      critical: plan.critical,
      changeId,
      plan: planJson(plan),
    });
    return 0;
  }
  ctx.io.err(`${preview.join("\n")}\n\n`);
  if (plan.critical && (o.yes === true || o.expect !== undefined)) {
    throw new UsageError(
      "This change has a CRITICAL finding (above), so --yes and --expect are not accepted: run it on a terminal and type the change id.",
    );
  }
  const signer = await loadSigner(o, ctx.network, ctx.io);
  const kp = signer.keypair;
  const p = await draftGovernanceProposal(env, planned, {
    creator: kp.publicKey(),
    label: (o.label as string | undefined) ?? defaultGovernLabel(verb, plan),
  });
  // A standing order's payee is checked here like a payout's: never paid, or a look-alike.
  const gate = await payeeGate(ctx, p);
  const view = await showAndConfirm(
    ctx,
    p,
    {
      verb: "propose",
      question: `Post this governance proposal (${governCallsText(plan)}) to the pool as ${kp.publicKey()}?`,
      alwaysGovernance: true,
      token: changeId,
      reasons: [...governReasons(plan), ...(gate.reasons ?? [])],
      ...(gate.firstPayees ? { firstPayees: gate.firstPayees } : {}),
    },
    o,
  );
  const posted = await ctx.client(false).create(draftOf(p), signProposer(p, kp));
  emit(
    ctx,
    `Posted ${verb} proposal ${posted.proposal.id} (${statusWords(posted.proposal)}, ${p.chunks.length} chunk${p.chunks.length === 1 ? "" : "s"}).\nShort id ${view.shortId}. The signers run carried approve ${posted.proposal.id}; then carried execute ${posted.proposal.id} runs the calls in order.`,
    {
      id: posted.proposal.id,
      shortId: view.shortId,
      ...(posted.number === undefined ? {} : { number: posted.number }),
      chunkCount: p.chunks.length,
      status: posted.proposal.status,
      critical: plan.critical,
      changeId,
      plan: planJson(plan),
    },
  );
  return 0;
}

// ---------------------------------------------------------------- the commands

export const TREASURY = [{ name: "treasury", help: "the smart treasury: a C address" }] as const;

const SIGNER_OPTIONS = {
  signer: {
    type: "list",
    value: "SIGNER",
    help: "the signer: a key in your keystore, someone else's key (ed25519:G...), an account that authorizes for itself (delegated:G...) or a passkey (the passkey:... line of the web app's passkey page); repeat for several",
  },
  "signer-classic": {
    type: "list",
    value: "G...",
    help: "a classic multisig account as one signer: its own keys and its medium threshold decide",
  },
  rule: { type: "list", value: "NAME_OR_ID", help: RULE_HELP },
  threshold: {
    type: "list",
    value: "RULE=N",
    help: "also set the approvals a rule needs after the change, in the same proposal (for example governance=3); repeat for several",
  },
} as const;

/** The `--rule` names of a command's options, as core's composers take them. */
function ruleTokens(o: Record<string, unknown>): { ruleTokens?: string[] } {
  return o.rule === undefined ? {} : { ruleTokens: o.rule as string[] };
}

/** `--rule` and `--threshold` together, for the commands that take both. */
function ruleAndThresholds(o: Record<string, unknown>): {
  ruleTokens?: string[];
  thresholds?: string[];
} {
  return {
    ...ruleTokens(o),
    ...(o.threshold === undefined ? {} : { thresholds: o.threshold as string[] }),
  };
}

export const governAddSigner: Command = {
  name: "govern add-signer",
  summary: "Add a signer to a smart treasury's rules, with a preview of what it does",
  usage:
    "carried govern add-signer <treasury> --signer NAME|passkey:...|ed25519:G...|delegated:G... [--rule RULE ...] [--threshold RULE=N ...] --key NAME",
  description: `Builds one proposal that adds the signer to rules of the treasury. Without --rule it adds the signer to every rule that carries the whole team (the rules are listed in the plan). A rule's threshold is not raised by the account when a signer is added (a strict 3 of 3 becomes 3 of 4), so name the new threshold in the same change with --threshold RULE=N: it is raised after the signer is added. ${NOTE}`,
  positionals: TREASURY,
  options: { ...SIGNER_OPTIONS, ...COMMON },
  examples: [
    "carried govern add-signer CABC... --signer dana --threshold governance=3 --key alice",
    "carried govern add-signer CABC... --signer ed25519:GDEF... --rule payout --key alice",
  ],
  run: (args, ctx) =>
    runGovern(ctx, args, "add-signer", (run) => {
      const { refs, names } = signersFrom(args.options, run.keysDir);
      for (const [k, v] of names) run.named.set(k, v);
      return composeAddSigner({
        rules: run.rules,
        treasury: run.treasury,
        signers: refs,
        ...ruleAndThresholds(args.options),
      });
    }),
};

/** The rules that carry every signer of the rules that govern the treasury itself (the team), setup rule 0 left out. */
export const wholeTeamRules = coreWholeTeamRules;

export const governRemoveSigner: Command = {
  name: "govern remove-signer",
  summary: "Remove a signer from a smart treasury's rules (offboarding), with a preview",
  usage:
    "carried govern remove-signer <treasury> --signer NAME|passkey:...|ed25519:G... [--rule RULE ...] [--threshold RULE=N ...] --key NAME",
  description: `Builds one proposal that removes the signer. Without --rule it removes the signer from every rule that has it. A rule that needs more approvals than it would have signers is refused: lower what it needs in the same change with --threshold RULE=N, and the threshold is lowered before the signer goes. The approvals the signer already gave to open proposals stop counting; the plan lists them. ${NOTE}`,
  positionals: TREASURY,
  options: { ...SIGNER_OPTIONS, ...COMMON },
  examples: [
    "carried govern remove-signer CABC... --signer ed25519:GDEF... --threshold governance=2 --key alice",
  ],
  run: (args, ctx) =>
    runGovern(ctx, args, "remove-signer", (run) => {
      const { refs, names } = signersFrom(args.options, run.keysDir);
      for (const [k, v] of names) run.named.set(k, v);
      return composeRemoveSigner({
        rules: run.rules,
        signers: refs,
        ...ruleAndThresholds(args.options),
      });
    }),
};

export const governThreshold: Command = {
  name: "govern threshold",
  summary: "Change how many approvals a smart treasury's rule needs, with a preview",
  usage: "carried govern threshold <treasury> --rule RULE --to N --key NAME",
  description: `Builds one proposal that sets the approvals a rule needs. The change runs through the treasury's own execute call (a rule scoped to the treasury cannot call a policy directly), with the rule struct read from the account itself. A threshold above the rule's signers is refused. This product changes the threshold of a plain threshold rule; a weighted rule's weights are not edited here. ${NOTE}`,
  positionals: TREASURY,
  options: {
    rule: { type: "list", value: "NAME_OR_ID", help: RULE_HELP },
    to: { type: "number", value: "N", help: "the approvals the rule needs after the change" },
    ...COMMON,
  },
  examples: ['carried govern threshold CABC... --rule "payout XLM" --to 3 --key alice'],
  run: (args, ctx) =>
    runGovern(ctx, args, "threshold", (run) =>
      composeThreshold({
        rules: run.rules,
        ...ruleTokens(args.options),
        ...(args.options.to === undefined ? {} : { to: args.options.to as number }),
      }),
    ),
};

export const governLimit: Command = {
  name: "govern limit",
  summary: "Change a smart treasury's spending limit for a rule, with a preview",
  usage: "carried govern limit <treasury> --rule RULE --amount AMOUNT --key NAME",
  description: `Builds one proposal that sets the limit a payout rule allows per period, in whole units of the rule's token (the period stays as it is). Like a threshold change it runs through the treasury's own execute call. The limit counts from the moment it is set. ${NOTE}`,
  positionals: TREASURY,
  options: {
    rule: { type: "list", value: "NAME_OR_ID", help: RULE_HELP },
    amount: {
      type: "string",
      value: "AMOUNT",
      help: "the limit per period, in whole units (12.5)",
    },
    ...COMMON,
  },
  examples: ['carried govern limit CABC... --rule "payout XLM" --amount 500 --key alice'],
  run: (args, ctx) =>
    runGovern(ctx, args, "limit", (run) =>
      composeLimit({
        rules: run.rules,
        ...ruleTokens(args.options),
        ...(args.options.amount === undefined ? {} : { amount: args.options.amount as string }),
        decimalsOf: (token) =>
          readContractDecimals(ctx.rpc(), ctx.network, TESTNET_READ_SOURCE, token),
        parseAmount,
      }),
    ),
};

export const governExpiry: Command = {
  name: "govern expiry",
  summary: "Set, renew or remove the end of a smart treasury's rule, with a preview",
  usage:
    "carried govern expiry <treasury> --rule RULE (--until-days N | --until-ledger N | --none) --key NAME",
  description: `Builds one proposal that sets the last ledger a rule is valid for (a day is about 17,280 ledgers), or removes the end with --none. A renewal of a rule that has ended releases the proposals it was holding: the plan says which. A script uses --until-ledger: a day count moves with the ledger, and so does the change id. A governance rule with an end is a warning, and a critical finding when it ends within 30 days. ${NOTE}`,
  positionals: TREASURY,
  options: {
    rule: { type: "list", value: "NAME_OR_ID", help: RULE_HELP },
    "until-days": { type: "number", value: "N", help: "end the rule this many days from now" },
    "until-ledger": { type: "number", value: "N", help: "end the rule at this ledger" },
    none: { type: "boolean", help: "remove the end: the rule never expires" },
    ...COMMON,
  },
  examples: [
    "carried govern expiry CABC... --rule governance --until-days 365 --key alice",
    'carried govern expiry CABC... --rule "payout XLM" --none --key alice',
  ],
  run: (args, ctx) =>
    runGovern(ctx, args, "expiry", (run) => {
      const o = args.options;
      return composeExpiry({
        rules: run.rules,
        ledger: run.state.ledger,
        ...ruleTokens(o),
        ...(o["until-days"] === undefined ? {} : { untilDays: o["until-days"] as number }),
        ...(o["until-ledger"] === undefined ? {} : { untilLedger: o["until-ledger"] as number }),
        ...(o.none === undefined ? {} : { none: o.none as boolean }),
      });
    }),
};

export const governRemoveRule: Command = {
  name: "govern remove-rule",
  summary: "Remove a rule from a smart treasury (for example the setup rule 0), with a preview",
  usage: "carried govern remove-rule <treasury> --rule RULE --key NAME",
  description: `Builds one proposal that removes a rule. Removing the setup rule 0 of a treasury made in handover mode is the step that makes it safe to fund: run it as the team's governance signers (the rule that authorizes it is the governance rule, never rule 0 itself). A removal that would leave no rule able to change the treasury is refused as a lockout. Proposals approved under the removed rule can never run; the plan lists them. ${NOTE}`,
  positionals: TREASURY,
  options: {
    rule: { type: "list", value: "NAME_OR_ID", help: RULE_HELP },
    ...COMMON,
  },
  examples: ["carried govern remove-rule CABC... --rule 0 --key alice"],
  run: (args, ctx) =>
    runGovern(ctx, args, "remove-rule", (run) =>
      composeRemoveRule({ rules: run.rules, ...ruleTokens(args.options) }),
    ),
};
