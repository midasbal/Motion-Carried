import {
  assertSigningAllowed,
  BATCH_WASM_HASHES,
  bootstrapRule,
  buildCreatePlan,
  type CostEstimate,
  type CreatePlan,
  CreateRefused,
  createSetupParams,
  DEFAULT_HORIZON_DAYS,
  DeploymentUnknown,
  daysText,
  delegatedSigner,
  deployContract,
  ed25519Signer,
  estimateContractDeploy,
  estimateCreateCost,
  estimateSmartAccountDeploy,
  extendOwnEntries,
  formatUnits,
  fundsProblem,
  handoverInstructions,
  horizonLedgers,
  type OwnExtension,
  type PlanSigner,
  type PlanToken,
  planClassicMember,
  priceText,
  RentRefused,
  type RuleView,
  readArchivalSettings,
  readBaseReserve,
  readContractDecimals,
  registerOnCreation,
  renderCreatePlan,
  requirementText,
  SetupFailed,
  type SetupResult,
  type SetupStep,
  setupSafeTreasury,
  signingKeyNames,
  spendableStroops,
  TESTNET_CONTRACTS,
  TESTNET_READ_SOURCE,
  TemplateRefused,
} from "@motion-carried/core";
import { type Keypair, StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import type { Ctx } from "../context.js";
import {
  CREATE_EXAMPLE,
  CREATE_OPTIONS,
  missingInputs,
  parsePeriod,
  type RawCreate,
  type RawToken,
  rawCreateOf,
} from "../create-input.js";
import { describeKey, keysDirectory, openKey, validName } from "../keystore.js";
import { payeesDirectory } from "../payees.js";
import { askPassphrase, KEY_OPTIONS, type KeyOptions, loadSigner } from "../secrets.js";
import { parseSignerSpec } from "../signer-spec.js";
import { tryRememberTreasury } from "../treasuries.js";
import type { Command } from "./command.js";
import { emit, POOL_PRIVACY_NOTE, parseAmount } from "./shared.js";

const explorerTx = (network: string, tx: string): string =>
  `https://stellar.expert/explorer/${network === "mainnet" ? "public" : "testnet"}/tx/${tx}`;

/** Why the plan cannot be made, as a usage error with the one complete example command. */
function incomplete(missing: readonly string[]): UsageError {
  return new UsageError(
    `This command needs more to go on:\n${missing.map((m) => `  - ${m}`).join("\n")}\n\nA complete example (three signers from your keystore, a limit of 1000 XLM a day):\n  ${CREATE_EXAMPLE}\n\nCarried key list shows your keys; carried key new NAME makes one. Run carried help treasury create smart for every option, or put the same fields in a JSON file with --file.`,
  );
}

async function tokensOf(ctx: Ctx, raw: RawCreate): Promise<PlanToken[]> {
  const out: PlanToken[] = [];
  for (const t of (raw.tokens.length > 0 ? raw.tokens : [{}]) as readonly RawToken[]) {
    const contract = t.contract ?? TESTNET_CONTRACTS.nativeAsset;
    if (!StrKey.isValidContract(contract)) {
      throw new UsageError(`"${contract}" is not a token contract address (a C address).`);
    }
    const native = contract === TESTNET_CONTRACTS.nativeAsset;
    const label = t.label ?? (native ? "XLM" : undefined);
    if (!label) {
      throw new UsageError(
        `Give --token-label for the token ${contract}: a short name used in the rule name, such as USDC.`,
      );
    }
    let decimals = 7;
    if (!native) {
      const read = await readContractDecimals(
        ctx.rpc(),
        ctx.network,
        TESTNET_READ_SOURCE,
        contract,
      );
      if (read === undefined) {
        throw new UsageError(
          `The token ${contract} did not report its decimals, so an amount cannot be written for it. Nothing was created.`,
        );
      }
      decimals = read;
    }
    if (t.noLimit && t.limit !== undefined) {
      throw new UsageError("Give either --limit or --no-limit for a token, not both.");
    }
    out.push({
      contract,
      label,
      decimals,
      limit: t.noLimit ? null : parseAmount(t.limit as string, decimals),
      periodLedgers: parsePeriod(t.period),
      ...(t.threshold !== undefined ? { threshold: t.threshold } : {}),
    });
  }
  return out;
}

/** Everything the plan needs from the person and the chain, resolved. Nothing is signed or sent. */
async function resolveInput(
  ctx: Ctx,
  raw: RawCreate,
  o: KeyOptions,
): Promise<{
  input: Parameters<typeof buildCreatePlan>[0];
  deployerKeypair?: Keypair;
}> {
  const keysDir = keysDirectory(o["keys-dir"]);
  const extendDays = raw.noExtend ? undefined : (raw.extendDays ?? DEFAULT_HORIZON_DAYS);
  const signers: PlanSigner[] = raw.signers.map((text) => {
    const spec = parseSignerSpec(text, keysDir);
    return {
      ref: spec.ref,
      label: spec.label,
      ...(spec.address ? { address: spec.address } : {}),
      ...(spec.keyName ? { keyName: spec.keyName } : {}),
    };
  });
  for (const g of raw.classic) {
    if (!StrKey.isValidEd25519PublicKey(g)) {
      throw new UsageError(`"${g}" is not a G address: --signer-classic takes a classic account.`);
    }
    let classic: Awaited<ReturnType<typeof planClassicMember>>;
    try {
      classic = await planClassicMember(ctx.horizon(), g);
    } catch (e) {
      throw new UsageError(
        `The classic account ${g} could not be read or planned (${e instanceof Error ? e.message : String(e)}). Nothing was created.`,
      );
    }
    signers.push({ ref: delegatedSigner(g), label: g, address: g, classic });
  }
  const memberKeys = raw.memberKeys.map((n) => {
    const name = validName(n);
    let info: ReturnType<typeof describeKey>;
    try {
      info = describeKey(keysDir, name);
    } catch {
      throw new UsageError(`There is no key named "${name}" in the keystore (--member-key).`);
    }
    return { name, address: info.publicKey };
  });
  let deployer: { address: string; keyName?: string };
  let deployerKeypair: Keypair | undefined;
  if (o["key-stdin"]) {
    deployerKeypair = (await loadSigner(o, ctx.network, ctx.io)).keypair;
    deployer = { address: deployerKeypair.publicKey() };
  } else {
    const name = validName(raw.key as string);
    let info: ReturnType<typeof describeKey>;
    try {
      info = describeKey(keysDir, name);
    } catch {
      throw new UsageError(
        `There is no key named "${name}" in the keystore (--key). Make one with carried key new ${name}.`,
      );
    }
    deployer = { address: info.publicKey, keyName: name };
  }
  let batch: NonNullable<Parameters<typeof buildCreatePlan>[0]["batch"]> | undefined;
  if (raw.batchContract !== undefined) {
    if (!StrKey.isValidContract(raw.batchContract)) {
      throw new UsageError(`"${raw.batchContract}" is not a contract address (a C address).`);
    }
    batch = { kind: "existing", contract: raw.batchContract };
  } else if (raw.batch) {
    batch = { kind: "deploy" };
  }
  return {
    input: {
      ...(raw.name !== undefined ? { name: raw.name } : {}),
      network: ctx.network.name,
      signers,
      ...(raw.governanceThreshold !== undefined
        ? { governanceThreshold: raw.governanceThreshold }
        : {}),
      ...(raw.payoutThreshold !== undefined ? { payoutThreshold: raw.payoutThreshold } : {}),
      tokens: await tokensOf(ctx, raw),
      ...(batch ? { batch } : {}),
      deployer,
      memberKeys,
      ...(extendDays !== undefined ? { extendDays } : {}),
    },
    ...(deployerKeypair ? { deployerKeypair } : {}),
  };
}

/** The explorer link line of one step. */
const stepLine = (network: string, s: SetupStep): string =>
  `${s.step}${s.txHash ? `\n      ${explorerTx(network, s.txHash)}` : ""}${s.detail ? `\n      ${s.detail}` : ""}`;

/**
 * What a person does when a deployment's result never showed up: where the contract would be and
 * how to go on. For the treasury, running the same command again finds that address first.
 */
export function unknownDeploymentText(e: DeploymentUnknown, what: "treasury" | "batch"): string {
  const lines = [
    `DEPLOYMENT NOT CONFIRMED. The network took the deployment (transaction ${e.hash}) but its result did not show up in time. If it landed, the ${what === "treasury" ? "treasury" : "batch contract"} is at ${e.contract}.`,
  ];
  if (what === "treasury") {
    lines.push(
      "  To go on, run the same command again. It looks at that address first: a treasury that is there, with only its setup rule 0, is carried on from where it stands (no second treasury is made); if the transaction never landed, it deploys again.",
      `  To look first: carried check ${e.contract}`,
    );
  } else {
    lines.push(
      `  Nothing else was done. Run the command again to deploy a new batch contract, or pass --batch-contract ${e.contract} once it shows on the network.`,
    );
  }
  return lines.join("\n");
}

/** What a person does when the setup stopped after the account existed. Names the account and the exact commands. */
export function recoveryText(
  plan: CreatePlan,
  failure: SetupFailed,
  extra: { creationTx?: string; batchContract?: string; registered: boolean },
): string {
  const a = failure.account;
  const lines = [
    `SETUP STOPPED. The account exists: ${a}`,
    `  Steps that finished: ${failure.steps.length === 0 ? "none" : failure.steps.map((s) => s.step).join("; ")}.`,
  ];
  if (failure.bootstrapRemoved) {
    lines.push(
      `  Rule 0 (the bootstrap rule) was removed. Read the account with: carried check ${a}`,
    );
  } else if (plan.mode === "full") {
    lines.push(
      "  Rule 0 (the bootstrap rule) is still in place. It is held by the same signers and threshold as governance, so it is no weaker than the finished treasury, and the account holds nothing.",
      `  To see what is there: carried check ${a}`,
      `  To finish: if the rules are the ones in the plan, the governance signers remove rule 0 with: carried govern remove-rule ${a} --rule 0 --key NAME`,
      "  Do not fund the treasury until rule 0 is gone and carried check shows no Default rule.",
    );
  } else {
    lines.push(
      "  Rule 0 (the bootstrap rule) is still in place and held by the creator's key alone. THE TREASURY IS NOT SAFE TO FUND.",
      `  To see what is there: carried check ${a}`,
      `  The team's governance signers remove rule 0 with: carried govern remove-rule ${a} --rule 0 --key NAME`,
    );
  }
  if (!extra.registered && extra.creationTx) {
    lines.push(
      `  Books are not registered: carried treasury register ${a} --creation-tx ${extra.creationTx}`,
    );
  }
  if (plan.input.extendDays !== undefined) {
    lines.push(
      `  Its rent was not extended (a new account's own entries last 7 to 30 days): carried extend ${a} --days ${plan.input.extendDays} --key NAME`,
    );
  }
  if (extra.batchContract) {
    lines.push(
      `  The batch contract ${extra.batchContract} was deployed; to try again reuse it with --batch-contract ${extra.batchContract}.`,
    );
  }
  lines.push(`  The error: ${(failure.cause as Error | undefined)?.message ?? failure.message}`);
  return lines.join("\n");
}

/** The rules read back from the chain, one line each, in plain words. */
function ruleSummary(rules: readonly RuleView[], plan: CreatePlan, account: string): string[] {
  const tokens = new Map(plan.input.tokens.map((t) => [t.contract, t]));
  return rules.map((r) => {
    const limit = r.policies.find((p) => p.kind === "spending-limit");
    const t = r.scope.kind === "call" ? tokens.get(r.scope.contract) : undefined;
    const lim =
      limit?.limit !== undefined
        ? `; limit ${formatUnits(limit.limit, { symbol: t?.label ?? "", decimals: t?.decimals ?? 7 }).trim()} per ${limit.periodLedgers} ledgers`
        : "";
    const scope =
      r.scope.kind === "call"
        ? r.scope.contract === account
          ? "calls on the treasury itself"
          : `calls to ${r.scope.contract}`
        : r.scope.kind;
    return `  rule ${r.id} "${r.name}" (${scope}): ${requirementText(r)}${lim}`;
  });
}

/** Passphrases: one per key, in order, the same one for all with --same-passphrase. */
type CreateKeyOptions = KeyOptions & { readonly "same-passphrase"?: boolean };

async function openKeys(
  names: readonly string[],
  o: CreateKeyOptions,
  ctx: Ctx,
  already: ReadonlyMap<string, Keypair>,
): Promise<Map<string, Keypair>> {
  const keys = new Map(already);
  const dir = keysDirectory(o["keys-dir"]);
  let shared: string | undefined;
  for (const name of names) {
    const address = describeKey(dir, name).publicKey;
    if (keys.has(address)) continue;
    let passphrase: string;
    if (o["same-passphrase"] && shared !== undefined) passphrase = shared;
    else passphrase = await askPassphrase(o, ctx.io, `Passphrase for key "${name}": `);
    if (o["same-passphrase"]) shared = passphrase;
    keys.set(address, await openKey(dir, name, passphrase));
  }
  return keys;
}

/** What became of the rent extension that ends the creation. */
type RentOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "done"; readonly extension: OwnExtension }
  | { readonly kind: "failed"; readonly error: string };

/**
 * The last step of the creation: extend the treasury's own entries. The treasury exists and works
 * either way, so a failure here is reported with the command that does it later, never raised.
 */
async function extendCreated(
  ctx: Ctx,
  plan: CreatePlan,
  payer: Keypair,
  account: string,
  deployedBatch: string | undefined,
  progress: (s: SetupStep) => void,
): Promise<RentOutcome> {
  const days = plan.input.extendDays;
  if (days === undefined) return { kind: "skipped" };
  try {
    const extension = await extendOwnEntries(ctx.rpc(), ctx.network, payer, account, {
      days,
      ...(deployedBatch ? { deployedBatch } : {}),
      onSent: (sent, i) =>
        progress({
          id: "extend",
          step: `extended the rent of the treasury's own entries (transaction ${i + 1})`,
          txHash: sent.outcome.hash,
        }),
    });
    return { kind: "done", extension };
  } catch (e) {
    return { kind: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

/** The rent paragraph of the result: what was extended and to when, what is shared, or how to do it later. */
function rentLines(rent: RentOutcome, account: string, days: number | undefined): string[] {
  const later = `carried extend ${account} --days ${days ?? DEFAULT_HORIZON_DAYS} --key NAME`;
  if (rent.kind === "skipped") {
    return [
      `Rent: not extended (--no-extend). A new treasury's own entries last 7 to 30 days; extend them with: ${later}`,
    ];
  }
  if (rent.kind === "failed") {
    return [`Rent: NOT extended (${rent.error}). The treasury works; extend it with: ${later}`];
  }
  const { extension: x } = rent;
  const shared = x.shared.map(
    (e) =>
      `  ${e.label}: ${e.daysLeft === undefined ? e.state : `${daysText(e.daysLeft)} days left`}`,
  );
  const heading =
    x.result === undefined
      ? `Rent: every own entry is already within a day of ${x.days} days or past it; nothing was extended.`
      : `Rent: extended ${x.plan.entries.length} own entries in ${x.result.hashes.length} ${x.result.hashes.length === 1 ? "transaction" : "transactions"} to ${x.days} days (every one lasts until at least ${x.until}); the network charged ${priceText(x.result.feeCharged)}.`;
  return [
    heading,
    ...(shared.length > 0
      ? ["Shared contracts are not extended (they belong to others); their time left:", ...shared]
      : []),
  ];
}

function rentJson(rent: RentOutcome): Record<string, unknown> {
  if (rent.kind === "skipped") return { extended: false, skipped: true };
  if (rent.kind === "failed") return { extended: false, error: rent.error };
  const { extension: x } = rent;
  return {
    extended: x.result !== undefined,
    days: x.days,
    until: x.until ?? null,
    entries: x.plan.entries.length,
    transactions: x.result?.hashes ?? [],
    feeCharged: x.result?.feeCharged.toString() ?? null,
    shared: x.shared.map((e) => ({ label: e.label, daysLeft: e.daysLeft ?? null })),
  };
}

export const treasuryCreateSmart: Command = {
  name: "treasury create smart",
  summary: "Create a smart treasury from the safe template, with its rules, and register its books",
  usage:
    "carried treasury create smart --signer NAME ... --limit AMOUNT --key NAME [--name TEXT] [--file treasury.json]",
  description:
    "Plans a smart treasury and shows the whole plan before anything is sent: every signer (the name and the whole address), every rule (who must approve, the spending limit in token units), the linter's findings, what each step costs (the deployments from a simulation, the later calls estimated from fees measured on testnet), and whether this machine can finish the setup. You confirm by typing the plan's code (a hash of the plan text; --yes is refused; --expect CODE is the unattended way, refused when a finding is critical). The setup then deploys the account, adds the governance, payout (and batch) rules, reads them back and compares them with the plan, proves the governance rule with a real call, and removes the bootstrap rule 0, so no Default rule is left, then extends the treasury's own entries (the account, its stored data and a batch contract it deployed) to --days from now (default 90; --no-extend skips it), because a new account's instance lives only 7 days; the shared policy, verifier and token contracts are shown with their days left and not paid for, and a failed extension leaves the treasury complete and prints the command that finishes it. If the deployment is not confirmed in time, the command prints the contract address it was deploying to and how to continue: the same command run again (same plan, same name) continues on that account if it holds only the setup rule, and never creates a second treasury; a different name or plan makes another. The creation is registered with the pool so the books open at zero from the creation transaction (--no-register skips it; if the registration fails the treasury is kept and the output says how to register later). " +
    "FULL mode: the keystore keys on this machine meet the governance threshold (for a delegated or classic signer, name its keys with --member-key), so every step runs here. HANDOVER mode: they do not, so rule 0 is held by the creator's key alone, the team's rules are added, and the command STOPS with the treasury NOT safe to fund; the team's governance signers finish it with carried govern remove-rule. A classic multisig account becomes one signer with --signer-classic G...: its own keys, weights and medium threshold decide, and nothing moves. " +
    "Inputs come from flags or a JSON file with the same fields (--file; flags win): name, signer, signer-classic, member-key, governance-threshold, payout-threshold, token, token-label, limit, no-limit, period, batch, batch-contract, days, no-extend, key, and tokens (a list of {token, label, limit, period, threshold} for several tokens). A token flag given with a file that lists several tokens is refused. The file of carried treasury create classic spells its fields differently (signers, masterWeight). Passphrases: each key asks in turn; with --passphrase-stdin one line per distinct key is read in this order: the deployer key (after the secret key line, with --key-stdin), then the signing keys in the order the signers are listed, then the member keys; --same-passphrase reads one and uses it for every key. Testnet only: mainnet is refused. A passkey is a signer too: register it on the web app's passkey page and give the whole passkey:... line it shows as --signer. It approves on the web app, so this machine never signs for it: in FULL mode the keys here still have to meet the governance threshold (--governance-threshold).",
  positionals: [],
  options: {
    ...CREATE_OPTIONS,
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    CREATE_EXAMPLE,
    "carried treasury create smart --file treasury.json --key deployer",
    "carried treasury create smart --signer alice --signer ed25519:GBCD... --signer-classic GXYZ... --member-key ops1 --member-key ops2 --limit 500 --period week --key deployer",
  ],
  async run(args, ctx) {
    const o = args.options as CreateKeyOptions & Record<string, unknown>;
    if (args.positionals.length > 0) {
      throw new UsageError(
        `Unexpected argument "${args.positionals[0]}". Signers are given with --signer NAME.`,
      );
    }
    assertSigningAllowed(ctx.network);
    const raw = rawCreateOf(args);
    const missing = missingInputs(raw, o["key-stdin"] === true);
    if (missing.length > 0) throw incomplete(missing);

    const { input, deployerKeypair } = await resolveInput(ctx, raw, o);
    let plan: CreatePlan;
    try {
      plan = buildCreatePlan(input);
    } catch (e) {
      if (e instanceof CreateRefused || e instanceof TemplateRefused) {
        throw new UsageError(`${e.message}\nNothing was created.`);
      }
      throw e;
    }

    if (plan.input.extendDays !== undefined) {
      // Refused from the network's own limit before anything is estimated, so a horizon it would not accept never reaches the screen.
      try {
        horizonLedgers(plan.input.extendDays, await readArchivalSettings(ctx.rpc()));
      } catch (e) {
        if (e instanceof RentRefused) throw new UsageError(`${e.message} Nothing was created.`);
        throw e;
      }
    }

    // What it will cost, from simulation where one is possible, and what the payer can spend.
    const deployer = input.deployer.address;
    const creator = ed25519Signer(
      TESTNET_CONTRACTS.ed25519Verifier,
      StrKey.decodeEd25519PublicKey(deployer),
    );
    const boot = bootstrapRule(
      plan.template,
      plan.mode === "handover" ? { signers: [creator], threshold: 1 } : undefined,
    );
    let payer: Awaited<ReturnType<ReturnType<Ctx["horizon"]>["loadAccount"]>>;
    try {
      payer = await ctx.horizon().loadAccount(deployer);
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) {
        throw new UsageError(
          `The paying account ${deployer} does not exist on the ${ctx.network.name}. Fund it first (on testnet the faucet does it). Nothing was created.`,
        );
      }
      throw e;
    }
    const simulated: { deploy: bigint; batchDeploy?: bigint } = {
      deploy: await estimateSmartAccountDeploy(ctx.rpc(), ctx.network, deployer, {
        wasmHash: TESTNET_CONTRACTS.accountWasmHash,
        signers: boot.signers,
        policies: boot.policies,
      }),
    };
    const batchHash = BATCH_WASM_HASHES[BATCH_WASM_HASHES.length - 1] as string;
    if (input.batch?.kind === "deploy") {
      try {
        simulated.batchDeploy = await estimateContractDeploy(
          ctx.rpc(),
          ctx.network,
          deployer,
          batchHash,
        );
      } catch (e) {
        throw new UsageError(
          `The pinned batch contract code is not usable on the ${ctx.network.name} right now (${e instanceof Error ? e.message : String(e)}). Deploy a batch contract yourself and pass it with --batch-contract. Nothing was created.`,
        );
      }
    }
    const cost: CostEstimate = estimateCreateCost(plan, simulated);
    const spendable = spendableStroops(
      payer as unknown as Parameters<typeof spendableStroops>[0],
      await readBaseReserve(ctx.horizon()),
    );
    ctx.io.err(`${POOL_PRIVACY_NOTE}\n\n${renderCreatePlan(plan, cost, spendable)}\n\n`);
    const short = fundsProblem(cost, spendable);
    if (short) throw new UsageError(short);

    if (plan.critical && o.expect !== undefined) {
      throw new UsageError(
        `--expect is not accepted: the plan has a critical finding (${plan.findings
          .filter((f) => f.severity === "critical")
          .map((f) => f.code)
          .join(", ")}). Read it above and run this on a terminal, typing ${plan.token}.`,
      );
    }
    await confirmAction(
      {
        verb: "create",
        token: plan.token,
        governance: true,
        question: `Create this treasury on the ${ctx.network.name}? It sends ${plan.steps.length} transactions.`,
        reasons: ["it creates a treasury and decides who controls it"],
      },
      {
        ...(o.yes === true ? { yes: true } : {}),
        ...(typeof o.expect === "string" ? { expect: o.expect } : {}),
      },
      ctx.io,
    );

    // The keys are opened only now, after the plan is confirmed: the deployer, then the signers.
    const stdin = new Map<string, Keypair>(
      deployerKeypair ? [[deployerKeypair.publicKey(), deployerKeypair]] : [],
    );
    const names = [
      ...(input.deployer.keyName ? [input.deployer.keyName] : []),
      ...signingKeyNames(plan),
    ];
    const keys = await openKeys(names, o, ctx, stdin);
    const payerKey = keys.get(deployer) as Keypair;

    const network = ctx.network.name;
    const progress = (s: SetupStep): void => {
      ctx.io.err(`  done: ${stepLine(network, s)}\n`);
    };
    let batchContract: string | undefined;
    let batchTx: string | undefined;
    if (input.batch?.kind === "deploy") {
      let dep: Awaited<ReturnType<typeof deployContract>>;
      try {
        dep = await deployContract(ctx.rpc(), ctx.network, payerKey, batchHash);
      } catch (e) {
        if (e instanceof DeploymentUnknown) ctx.io.err(`\n${unknownDeploymentText(e, "batch")}\n`);
        throw e;
      }
      batchContract = dep.contract;
      batchTx = dep.outcome.hash;
      progress({
        id: "deploy-batch",
        step: "deployed the batch contract",
        txHash: batchTx,
        detail: batchContract,
      });
    }

    const dir = payeesDirectory(o["payees-dir"] as string | undefined);
    let creationTx: string | undefined;
    const noteStep = (s: SetupStep): void => {
      progress(s);
      if ((s.id === "deploy" || s.id === "resume") && s.detail) {
        if (s.id === "deploy") creationTx = s.txHash;
        // Remembered the moment it exists, so a stopped setup is never lost; the address is already
        // on the screen, so a list that cannot be written never hides it.
        const why = tryRememberTreasury(dir, {
          network,
          address: s.detail,
          ...(input.name ? { name: input.name } : {}),
          added: ctx.now(),
        });
        if (why) {
          ctx.io.err(
            `  NOT SAVED: the list of treasuries on this machine could not be written (${why}). The treasury exists at ${s.detail}; add it later with: carried treasury add ${s.detail}\n`,
          );
        }
      }
    };
    let result: SetupResult;
    try {
      result = await setupSafeTreasury(
        ctx.rpc(),
        ctx.network,
        createSetupParams(plan, {
          deployer: payerKey,
          keys,
          ...(batchContract ? { batchContract } : {}),
          onStep: noteStep,
          ...(o["no-register"] === true
            ? {}
            : { onDeployed: registerOnCreation(ctx.client(false)) }),
        }),
      );
    } catch (e) {
      if (e instanceof SetupFailed) {
        const registered = e.steps.some((s) => s.id === "register");
        ctx.io.err(
          `\n${recoveryText(plan, e, {
            ...(creationTx ? { creationTx } : {}),
            ...(batchContract ? { batchContract } : {}),
            registered: registered || o["no-register"] === true,
          })}\n`,
        );
      }
      if (e instanceof DeploymentUnknown) {
        ctx.io.err(`\n${unknownDeploymentText(e, "treasury")}\n`);
      }
      throw e;
    }

    const rent = await extendCreated(ctx, plan, payerKey, result.account, batchContract, progress);
    const registered = result.steps.some((s) => s.id === "register");
    const first = plan.input.tokens[0];
    const payoutRule = result.rules.find((r) => r.name === `payout ${first?.label}`);
    const signerName =
      plan.input.signers.find((s) => s.keyName)?.keyName ?? input.deployer.keyName ?? "NAME";
    const complete = result.bootstrapRemoved;
    // The template's warnings and the final read-back's findings overlap: each is shown once.
    const shown = new Set<string>();
    const unique = result.findings.filter((f) => {
      if (shown.has(f.message)) return false;
      shown.add(f.message);
      return true;
    });
    const findings = unique.map((f) => ({
      code: f.code,
      severity: f.severity,
      message: f.message,
    }));
    const next = complete
      ? [
          `carried propose smart --treasury ${result.account} --rule ${payoutRule?.id ?? "RULE"} --payee ADDRESS:AMOUNT --key ${signerName}`,
          `fund it on the test network: https://friendbot.stellar.org/?addr=${result.account}   (open the address, or curl it)`,
          `carried books ${result.account}`,
          ...(registered || o["no-register"] === true
            ? []
            : [
                `carried treasury register ${result.account} --creation-tx ${creationTx ?? "HASH"}`,
              ]),
          `carried extend ${result.account} --days ${plan.input.extendDays ?? DEFAULT_HORIZON_DAYS} --key ${signerName}   (after the first funding: the balance in each token it holds has its own rent; name a token with --token)`,
        ]
      : [];
    const lines = [
      complete
        ? `Treasury created: ${result.account}${input.name ? `  (${input.name})` : ""}`
        : `Treasury created, NOT FINISHED: ${result.account}${input.name ? `  (${input.name})` : ""}`,
      `Creation transaction: ${creationTx ? explorerTx(network, creationTx) : "unknown"}`,
      "",
      "Rules read back from the chain:",
      ...ruleSummary(result.rules, plan, result.account),
      "",
      unique.length === 0 ? "Linter: no findings." : "Linter:",
      ...unique.map((f) => `  ${f.severity.toUpperCase().padEnd(7)} ${f.message}`),
      "",
      "Steps:",
      ...[
        ...(batchTx
          ? [
              {
                id: "deploy-batch" as const,
                step: "deployed the batch contract",
                txHash: batchTx,
                detail: batchContract,
              },
            ]
          : []),
        ...result.steps,
      ].map((s) => `  ${stepLine(network, s)}`),
      "",
      ...rentLines(rent, result.account, plan.input.extendDays),
      "",
      registered
        ? "Books: registered with the pool; they open at zero from the creation transaction."
        : o["no-register"] === true
          ? `Books: not registered (--no-register). Register with: carried treasury register ${result.account} --creation-tx ${creationTx ?? "HASH"}`
          : `Books: NOT registered (see the step above). Register with: carried treasury register ${result.account} --creation-tx ${creationTx ?? "HASH"}`,
      ...(complete
        ? ["", "Next:", ...next.map((n) => `  ${n}`)]
        : ["", ...handoverInstructions(result.account, result, input.name)]),
    ];
    emit(ctx, lines.join("\n"), {
      account: result.account,
      network,
      name: input.name ?? null,
      mode: plan.mode,
      complete,
      safeToFund: complete,
      creationTx: creationTx ?? null,
      batchContract:
        batchContract ?? (input.batch?.kind === "existing" ? input.batch.contract : null),
      registered,
      rules: result.rules.map((r) => ({
        id: r.id,
        name: r.name,
        scope: r.scope,
        signers: r.signers.length,
        requirement: requirementText(r),
      })),
      governanceRuleId: result.governanceRuleId,
      payoutRuleId: payoutRule?.id ?? null,
      findings,
      rent: rentJson(rent),
      batchDeployTx: batchTx ?? null,
      steps: [
        ...(batchTx ? [{ step: "deployed the batch contract", txHash: batchTx }] : []),
        ...result.steps,
      ].map((s) => ({
        step: s.step,
        txHash: s.txHash ?? null,
        link: s.txHash ? explorerTx(network, s.txHash) : null,
      })),
      next,
    });
    return 0;
  },
};
