import { createHash } from "node:crypto";
import {
  createSmartProposal,
  draftOf,
  type GovernOp,
  GovernRefused,
  isGovernanceScope,
  ledgerAfterDays,
  liveLintContext,
  type PlanTextOptions,
  type Proposal,
  plain,
  planSmartGovernance,
  type RuleView,
  readContractDecimals,
  readRuleStructs,
  readSmartState,
  type SignerRef,
  type SmartGovernPlan,
  type SmartState,
  signerId,
  signProposer,
  smartGovernCalls,
  smartPlanText,
  structRulesOf,
  TESTNET_CONTRACTS,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { type Ctx, NATIVE_UNITS } from "../context.js";
import { keysDirectory, listKeys } from "../keystore.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import { parseSignerSpec } from "../signer-spec.js";
import type { Command } from "./command.js";
import { emit, parseAmount, showAndConfirm } from "./shared.js";

// ---------------------------------------------------------------- shared pieces

const RULE_HELP =
  "a rule, by its name or its number (carried xray TREASURY lists them); repeat for several";

const COMMON = {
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

const NOTE =
  "It is a governance proposal: it is posted to the pool, the signers approve it with carried approve, and it runs with carried execute, one transaction per call, in order. Before anything is created it prints the rules now and after, the state after every call, the findings, and what the change does to each open proposal of the treasury; a change that would lock the treasury is refused, and one that leaves governance one lost key from being frozen is CRITICAL (--yes and --expect are refused: the change id is typed on a terminal). The change id is a digest of the treasury and the calls; a script reads it from --dry-run --json and names it with --expect. The preview is read from the chain as it is now, and is advice: approvals and execution are checked again against the chain then.";

function treasuryOf(ctx: Ctx, text: string | undefined): string {
  if (!text || !StrKey.isValidContract(text)) {
    throw new UsageError("Give the smart treasury's address (a C address) first.");
  }
  if (ctx.network.name !== "testnet") {
    throw new UsageError(
      "A smart treasury is changed on the test network only: the product has no registry on mainnet.",
    );
  }
  if (ctx.offline) {
    throw new UsageError(
      "carried govern cannot run with --offline: the plan reads the treasury's rules and the open proposals, and a change planned without them could lock the treasury.",
    );
  }
  return text;
}

/** A rule by name or number, refused when it is unknown or the name is ambiguous. */
export function ruleByToken(rules: readonly RuleView[], token: string): RuleView {
  const text = token.trim();
  if (/^\d+$/.test(text)) {
    const r = rules.find((x) => x.id === Number(text));
    if (!r) throw new UsageError(`The treasury has no rule ${text}.`);
    return r;
  }
  const named = rules.filter((x) => x.name === text);
  if (named.length === 1) return named[0] as RuleView;
  if (named.length === 0) {
    throw new UsageError(
      `The treasury has no rule named "${text}". Its rules: ${rules.map((r) => `${r.id} "${r.name}"`).join(", ")}.`,
    );
  }
  throw new UsageError(
    `More than one rule is named "${text}" (${named.map((r) => r.id).join(", ")}): give the number.`,
  );
}

function rulesFrom(
  rules: readonly RuleView[],
  tokens: readonly string[] | undefined,
): RuleView[] | undefined {
  if (!tokens || tokens.length === 0) return undefined;
  const out: RuleView[] = [];
  for (const t of tokens) {
    const r = ruleByToken(rules, t);
    if (!out.some((x) => x.id === r.id)) out.push(r);
  }
  return out;
}

/** `--threshold RULE=N`, repeatable: the approvals a rule needs after the change. */
export function thresholdOps(
  rules: readonly RuleView[],
  items: readonly string[] | undefined,
): GovernOp[] {
  return (items ?? []).map((item) => {
    const m = /^(.+)=(\d+)$/.exec(item.trim());
    if (!m) {
      throw new UsageError(
        `"${item}" is not RULE=N: write the rule (a name or number) and the approvals it needs after the change, for example --threshold governance=3.`,
      );
    }
    return {
      kind: "set-threshold",
      ruleId: ruleByToken(rules, m[1] as string).id,
      threshold: Number(m[2]),
    };
  });
}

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
    if (!StrKey.isValidEd25519PublicKey(g)) {
      throw new UsageError(`"${g}" is not a G address: --signer-classic takes a classic account.`);
    }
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
function labeller(keysDir: string, named: ReadonlyMap<string, string>) {
  const byAddress = new Map<string, string>();
  try {
    for (const k of listKeys(keysDir)) byAddress.set(k.publicKey, k.name);
  } catch {
    // an unreadable keystore only means fewer names
  }
  return (s: SignerRef): string => {
    if (s.kind === "delegated") {
      const name = named.get(signerId(s)) ?? byAddress.get(s.address);
      return `${name ? `${name} ` : ""}account ${s.address}`;
    }
    const hex = Buffer.from(s.keyData).toString("hex");
    if (s.verifier === TESTNET_CONTRACTS.ed25519Verifier && s.keyData.length === 32) {
      const address = StrKey.encodeEd25519PublicKey(Buffer.from(s.keyData));
      const name = named.get(signerId(s)) ?? byAddress.get(address);
      return `${name ? `${name} ` : ""}${address} (Ed25519 key)`;
    }
    return s.verifier === TESTNET_CONTRACTS.webauthnVerifier
      ? `passkey ${hex}`
      : `key ${hex} held by verifier ${s.verifier}`;
  };
}

interface Open {
  readonly proposals?: Proposal[];
  readonly unavailable?: string;
}

/** Every open proposal of the treasury, read and verified from the pool; says why when it cannot. */
async function openProposals(ctx: Ctx, treasury: string): Promise<Open> {
  try {
    const client = ctx.client(false);
    const list = await client.list(treasury, { status: "open", limit: 100 });
    const out: Proposal[] = [];
    for (const item of list.items) {
      const view = await client.get(item.id);
      if (!view.unchanged) out.push(view.view.proposal);
    }
    return { proposals: out };
  } catch (e) {
    return { unavailable: (e instanceof Error ? e.message : String(e)).split("\n")[0] as string };
  }
}

/**
 * The id of a change before any proposal exists (a proposal's own id covers a nonce nobody can know
 * in advance): a digest of the treasury, the rule that authorizes it and every call with its effect.
 * A person types it to confirm; a script reads it from --dry-run --json and names it with --expect.
 */
export function changeIdOf(plan: SmartGovernPlan): string {
  const text = JSON.stringify(
    { account: plan.account, via: plan.via, steps: plan.steps.map((s) => [s.summary, s.effects]) },
    (_k, v: unknown) =>
      typeof v === "bigint"
        ? v.toString()
        : v instanceof Uint8Array
          ? Buffer.from(v).toString("hex")
          : v,
  );
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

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

interface GovernRun {
  readonly treasury: string;
  readonly state: SmartState;
  readonly rules: readonly RuleView[];
  readonly keysDir: string;
  readonly named: Map<string, string>;
}

type BuildOps = (run: GovernRun) => Promise<GovernOp[]> | GovernOp[];

/** One run of every govern command: read, plan, print, confirm, draft, post. */
async function runGovern(
  ctx: Ctx,
  args: { positionals: string[]; options: Record<string, unknown> },
  verb: string,
  build: BuildOps,
): Promise<number> {
  const o = args.options;
  const treasury = treasuryOf(ctx, args.positionals[0]);
  const keysDir = keysDirectory(o["keys-dir"] as string | undefined);
  const state = await readSmartState(
    ctx.rpc(),
    ctx.network,
    treasury,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    { units: NATIVE_UNITS, horizon: ctx.horizon() },
  );
  const lintCtx = await liveLintContext(ctx.rpc(), treasury, state.rules);
  const run: GovernRun = { treasury, state, rules: state.rules, keysDir, named: new Map() };
  const ops = await build(run);
  const open = await openProposals(ctx, treasury);
  const label = labeller(keysDir, run.named);
  let plan: SmartGovernPlan;
  try {
    plan = planSmartGovernance(
      {
        account: treasury,
        state,
        ops,
        ...(open.proposals ? { proposals: open.proposals } : {}),
        ...(open.unavailable ? { proposalsUnavailable: open.unavailable } : {}),
        batchContracts: lintCtx.batchContracts ?? [],
        units: NATIVE_UNITS,
        ...(o.via !== undefined ? { via: o.via as number } : {}),
      },
      label,
    );
  } catch (e) {
    if (e instanceof GovernRefused) throw new UsageError(e.message);
    throw e;
  }
  const text: PlanTextOptions = { label, units: NATIVE_UNITS, ledger: state.ledger };
  const changeId = changeIdOf(plan);
  const preview = [
    ...smartPlanText(plan, text),
    "",
    `Change id ${changeId}: type it to confirm on a terminal; a script names it with --expect ${changeId}.`,
  ].map((l) => plain(l, { keep: " " }));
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
      "This change has a CRITICAL finding (above), so --yes and --expect are not accepted: run it on a terminal and type the proposal's id.",
    );
  }
  const signer = await loadSigner(o, ctx.network, ctx.io);
  const kp = signer.keypair;
  const structs = await readRuleStructs(
    ctx.rpc(),
    ctx.network,
    treasury,
    TESTNET_READ_SOURCE,
    structRulesOf(plan),
  );
  const { calls, ruleIds } = smartGovernCalls(plan, structs);
  const p = await createSmartProposal(ctx.rpc(), ctx.network, {
    account: treasury,
    creator: kp.publicKey(),
    sourceAccount: TESTNET_READ_SOURCE,
    calls,
    ruleIds,
    now: ctx.now(),
    directory: TESTNET_POLICIES,
    units: NATIVE_UNITS,
    label:
      (o.label as string | undefined) ??
      `${verb.replace("-", " ")} (${plan.steps.length} call${plan.steps.length === 1 ? "" : "s"})`,
  });
  const view = await showAndConfirm(
    ctx,
    p,
    {
      verb: "propose",
      question: `Post this governance proposal (${plan.steps.length} call${plan.steps.length === 1 ? "" : "s"}) to the pool as ${kp.publicKey()}?`,
      alwaysGovernance: true,
      token: changeId,
      reasons: plan.findings
        .filter((f) => f.severity === "critical")
        .map((f) => `critical finding: ${f.code}`),
    },
    o,
  );
  const posted = await ctx.client(false).create(draftOf(p), signProposer(p, kp));
  emit(
    ctx,
    `Posted ${verb} proposal ${posted.proposal.id} (${posted.proposal.status}, ${p.chunks.length} chunk${p.chunks.length === 1 ? "" : "s"}).\nShort id ${view.shortId}. The signers run carried approve ${posted.proposal.id}; then carried execute ${posted.proposal.id} runs the calls in order.`,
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

const TREASURY = [{ name: "treasury", help: "the smart treasury: a C address" }] as const;

const SIGNER_OPTIONS = {
  signer: {
    type: "list",
    value: "SIGNER",
    help: "the signer: a key in your keystore, someone else's key (ed25519:G...) or an account that authorizes for itself (delegated:G...); repeat for several",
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

export const governAddSigner: Command = {
  name: "govern add-signer",
  summary: "Add a signer to a smart treasury's rules, with a preview of what it does",
  usage:
    "carried govern add-signer <treasury> --signer NAME|ed25519:G...|delegated:G... [--rule RULE ...] [--threshold RULE=N ...] --key NAME",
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
      const chosen = rulesFrom(run.rules, args.options.rule as string[] | undefined);
      const targets = chosen ?? wholeTeamRules(run.rules, run.treasury);
      if (targets.length === 0) {
        throw new UsageError(
          "No rule carries the whole team, so there is no default. Name the rules with --rule.",
        );
      }
      const ops: GovernOp[] = targets.map((r) => ({
        kind: "add-signer",
        ruleId: r.id,
        signers: refs,
      }));
      return [...ops, ...thresholdOps(run.rules, args.options.threshold as string[] | undefined)];
    }),
};

/** The rules that carry every signer of the rules that govern the treasury itself (the team), setup rule 0 left out. */
export function wholeTeamRules(rules: readonly RuleView[], account: string): RuleView[] {
  const team = new Map<string, SignerRef>();
  for (const r of rules) {
    if (!isGovernanceScope(r.scope, account) || r.id === 0) continue;
    for (const s of r.signers) team.set(signerId(s), s);
  }
  return rules.filter((r) => {
    if (r.id === 0 && r.scope.kind === "default") return false;
    const has = new Set(r.signers.map(signerId));
    return [...team.keys()].every((id) => has.has(id));
  });
}

export const governRemoveSigner: Command = {
  name: "govern remove-signer",
  summary: "Remove a signer from a smart treasury's rules (offboarding), with a preview",
  usage:
    "carried govern remove-signer <treasury> --signer NAME|ed25519:G... [--rule RULE ...] [--threshold RULE=N ...] --key NAME",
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
      const chosen = rulesFrom(run.rules, args.options.rule as string[] | undefined);
      const ops: GovernOp[] = [];
      for (const s of refs) {
        const where = (chosen ?? run.rules).filter((r) =>
          r.signers.some((x) => signerId(x) === signerId(s)),
        );
        if (where.length === 0) {
          throw new UsageError(
            `That signer is not on ${chosen ? "the rules you named" : "any rule of the treasury"}.`,
          );
        }
        for (const r of where) ops.push({ kind: "remove-signer", ruleId: r.id, signer: s });
      }
      return [...ops, ...thresholdOps(run.rules, args.options.threshold as string[] | undefined)];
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
    runGovern(ctx, args, "threshold", (run) => {
      const to = args.options.to as number | undefined;
      if (to === undefined) throw new UsageError("Say the new number of approvals with --to N.");
      const chosen = rulesFrom(run.rules, args.options.rule as string[] | undefined);
      if (!chosen) throw new UsageError("Name the rule with --rule NAME_OR_ID.");
      return chosen.map((r) => ({ kind: "set-threshold", ruleId: r.id, threshold: to }));
    }),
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
    runGovern(ctx, args, "limit", async (run) => {
      const amount = args.options.amount as string | undefined;
      if (!amount) throw new UsageError("Say the new limit with --amount AMOUNT (whole units).");
      const chosen = rulesFrom(run.rules, args.options.rule as string[] | undefined);
      if (!chosen) throw new UsageError("Name the rule with --rule NAME_OR_ID.");
      const ops: GovernOp[] = [];
      for (const r of chosen) {
        const token = r.scope.kind === "call" ? r.scope.contract : undefined;
        if (!token) throw new UsageError(`${r.name} is not tied to one token, so it has no limit.`);
        const decimals = await readContractDecimals(
          ctx.rpc(),
          ctx.network,
          TESTNET_READ_SOURCE,
          token,
        );
        if (decimals === undefined) {
          throw new UsageError(
            `The token of rule ${r.id} did not report its decimals, so the amount cannot be written.`,
          );
        }
        ops.push({ kind: "set-limit", ruleId: r.id, limit: parseAmount(amount, decimals) });
      }
      return ops;
    }),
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
      const given = [o["until-days"], o["until-ledger"], o.none].filter((x) => x !== undefined);
      if (given.length !== 1) {
        throw new UsageError("Give exactly one of --until-days N, --until-ledger N or --none.");
      }
      const chosen = rulesFrom(run.rules, o.rule as string[] | undefined);
      if (!chosen) throw new UsageError("Name the rule with --rule NAME_OR_ID.");
      const ledger =
        o.none === true
          ? null
          : o["until-ledger"] !== undefined
            ? (o["until-ledger"] as number)
            : ledgerAfterDays(run.state.ledger, o["until-days"] as number);
      return chosen.map((r) => ({ kind: "set-expiry", ruleId: r.id, ledger }));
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
    runGovern(ctx, args, "remove-rule", (run) => {
      const chosen = rulesFrom(run.rules, args.options.rule as string[] | undefined);
      if (!chosen) throw new UsageError("Name the rule with --rule NAME_OR_ID.");
      return chosen.map((r) => ({ kind: "remove-rule", ruleId: r.id }));
    }),
};
