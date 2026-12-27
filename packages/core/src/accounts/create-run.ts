// Making a smart treasury, end to end, as one piece of code the command line and the web page both
// run: check the plan against the chain, price it, deploy, set the rules up, extend the rent, and
// say in plain words what stands if it stops half way. The two callers differ only in who signs
// (keys of a keystore, passkeys of a browser) and how they show it.
import type { Horizon, Keypair, rpc } from "@stellar/stellar-sdk";
import { StrKey } from "@stellar/stellar-sdk";
import { inclusionFee } from "../chain.js";
import { readBaseReserve } from "../classic/reserve.js";
import type { NetworkConfig } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import { registerOnCreation } from "../pool/client.js";
import { horizonLedgers, RentRefused } from "../rent/extend.js";
import { extendOwnEntries, type OwnExtension } from "../rent/own.js";
import { measureExtendRate } from "../rent/rate.js";
import { priceText } from "../rent/render.js";
import { readArchivalSettings } from "../rent/ttl.js";
import { DEFAULT_HORIZON_DAYS, daysText } from "../rent/types.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  buildCreatePlan,
  type CostEstimate,
  type CreateInput,
  type CreatePlan,
  CreateRefused,
  createSetupParams,
  DEPLOY_FEE_MEASURED,
  estimateCreateCost,
  fundsProblem,
  type NetworkPrices,
  renderCreatePlan,
  SETUP_FEE_ESTIMATES,
  spendableStroops,
} from "./create-plan.js";
import {
  DeploymentUnknown,
  deployContract,
  estimateContractDeploy,
  estimateSmartAccountDeploy,
} from "./deploy.js";
import { formatUnits } from "./headroom.js";
import { readNetworkPrices } from "./price-factor.js";
import { BATCH_WASM_HASHES } from "./registry.js";
import { type RuleView, requirementText } from "./rules.js";
import {
  type Approver,
  SetupFailed,
  type SetupResult,
  type SetupStep,
  setupSafeTreasury,
} from "./setup.js";
import { ed25519Signer } from "./signers.js";
import { bootstrapRule, TemplateRefused } from "./template.js";

/** What making a treasury reads and writes: the chain, and the pool the books are registered with. */
export interface CreateEnv {
  readonly network: NetworkConfig;
  readonly rpc: rpc.Server;
  readonly horizon: Horizon.Server;
  /** The pool to register the books with (called only when the run is to register them). */
  readonly client: () => PoolClient;
}

/** A plan that cannot be made or run, as a sentence for a person: nothing was created. */
export class CreateStopped extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreateStopped";
  }
}

export interface PreparedCreate {
  readonly plan: CreatePlan;
  readonly cost: CostEstimate;
  readonly spendable: bigint;
  /** What the network charges now against what the figures were measured at (see `NetworkPrices`). */
  readonly prices: NetworkPrices;
  /** The plan with its costs, as the command line prints it. */
  readonly text: string;
  /** Set when the paying account cannot cover the creation. */
  readonly short?: string;
}

export interface PrepareCreateOptions {
  /**
   * The paying account is a key made for this one creation and thrown away: it is never a signer.
   * A plan that names it as one is refused, so it cannot come to hold a say in the treasury.
   */
  readonly disposableCreator?: boolean;
  /**
   * The paying key does not exist on the network yet and is funded from the test network's faucet
   * only after the person confirms. The plan is priced from a public read-only account, nothing
   * is asked of the faucet, and the funds check assumes what the faucet gives.
   */
  readonly fundedLater?: boolean;
}

/** What the test network's faucet gives a new account: 10,000 XLM. */
export const FAUCET_GRANT_STROOPS = 100_000_000_000n;

/**
 * The plan of an input, with nothing read or sent: a plan that cannot be made throws `CreateStopped`
 * (a sentence ending "Nothing was created."). A front end calls it before it spends anything on a creation.
 */
export function planOrStop(input: CreateInput): CreatePlan {
  try {
    return buildCreatePlan(input);
  } catch (e) {
    if (e instanceof CreateRefused || e instanceof TemplateRefused) {
      throw new CreateStopped(`${e.message}\nNothing was created.`);
    }
    throw e;
  }
}

/**
 * Build the plan, check it against the network (the rent horizon, the paying account), price it
 * and say what the payer can spend. Nothing is signed or sent. Throws `CreateStopped` (a sentence
 * that ends "Nothing was created.") for anything that stops a plan, never a half result.
 */
export async function prepareCreate(
  env: CreateEnv,
  input: CreateInput,
  opts: PrepareCreateOptions = {},
): Promise<PreparedCreate> {
  if (opts.disposableCreator) {
    const clash = input.signers.find((s) => s.address === input.deployer.address);
    if (clash) {
      throw new CreateStopped(
        "The key that pays for this creation is thrown away when the page closes, so it cannot be a signer. Name your own keys. Nothing was created.",
      );
    }
  }
  const plan = planOrStop(input);
  if (plan.input.extendDays !== undefined) {
    // Refused from the network's own limit before anything is estimated, so a horizon it would not accept never reaches the screen.
    try {
      horizonLedgers(plan.input.extendDays, await readArchivalSettings(env.rpc));
    } catch (e) {
      if (e instanceof RentRefused) throw new CreateStopped(`${e.message} Nothing was created.`);
      throw e;
    }
  }
  const deployer = input.deployer.address;
  if (opts.fundedLater && !env.network.friendbotUrl) {
    throw new CreateStopped(
      `The ${env.network.name} has no faucet to fund the paying key later. Nothing was created.`,
    );
  }
  // Simulations need an account that exists; a read-only public one stands in for a key not yet funded.
  const simulateFrom = opts.fundedLater ? TESTNET_READ_SOURCE : deployer;
  const creator = ed25519Signer(
    TESTNET_CONTRACTS.ed25519Verifier,
    StrKey.decodeEd25519PublicKey(deployer),
  );
  const boot = bootstrapRule(
    plan.template,
    plan.mode === "handover" ? { signers: [creator], threshold: 1 } : undefined,
  );
  let payer: Awaited<ReturnType<Horizon.Server["loadAccount"]>> | undefined;
  if (!opts.fundedLater) {
    try {
      payer = await env.horizon.loadAccount(deployer);
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) {
        throw new CreateStopped(
          `The paying account ${deployer} does not exist on the ${env.network.name}. Fund it first (on testnet the faucet does it). Nothing was created.`,
        );
      }
      throw e;
    }
  }
  const extendRate =
    plan.input.extendDays === undefined ? undefined : await measureExtendRate(env.rpc, env.network);
  const simulated: {
    deploy: bigint;
    batchDeploy?: bigint;
    extendRate?: NonNullable<Awaited<ReturnType<typeof measureExtendRate>>>;
  } = {
    // The entry measured is a small one: the treasury's own entries run larger. Half again as much
    // was measured on 22 December 2026; a real creation on 27 December was charged a quarter more
    // than that estimated, so the factor is two.
    ...(extendRate
      ? { extendRate: { ...extendRate, perEntryPerDay: extendRate.perEntryPerDay * 2n } }
      : {}),
    deploy: await estimateSmartAccountDeploy(env.rpc, env.network, simulateFrom, {
      wasmHash: TESTNET_CONTRACTS.accountWasmHash,
      signers: boot.signers,
      policies: boot.policies,
    }),
  };
  if (input.batch?.kind === "deploy") {
    try {
      simulated.batchDeploy = await estimateContractDeploy(
        env.rpc,
        env.network,
        simulateFrom,
        batchWasmHash(),
      );
    } catch (e) {
      throw new CreateStopped(
        `The pinned batch contract code is not usable on the ${env.network.name} right now (${e instanceof Error ? e.message : String(e)}). Deploy a batch contract yourself and name it. Nothing was created.`,
      );
    }
  }
  const cost = estimateCreateCost(plan, {
    ...simulated,
    inclusionBid: await inclusionFee(env.rpc),
  });
  const baseReserve = await readBaseReserve(env.horizon);
  const spendable = payer
    ? spendableStroops(payer, baseReserve)
    : FAUCET_GRANT_STROOPS - 2n * baseReserve;
  // How far above its usual level the network is says the same whatever the plan: it is read from
  // one reference deployment, not from this plan's own (a rule with more signers costs more at any price).
  const prices: NetworkPrices = await readNetworkPrices(env.rpc, env.network, simulateFrom).catch(
    () => ({
      deploy: Math.round((Number(simulated.deploy) / Number(DEPLOY_FEE_MEASURED)) * 10) / 10,
      ...(extendRate
        ? {
            rent:
              Math.round(
                (Number(extendRate.perEntryPerDay) /
                  Number(SETUP_FEE_ESTIMATES.extendPerEntryPerDay)) *
                  10,
              ) / 10,
          }
        : {}),
      readAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    }),
  );
  const short = fundsProblem(cost, spendable, prices);
  return {
    plan,
    cost,
    spendable,
    prices,
    text: renderCreatePlan(plan, cost, spendable, prices, opts.fundedLater === true),
    ...(short ? { short } : {}),
  };
}

const batchWasmHash = (): string => BATCH_WASM_HASHES[BATCH_WASM_HASHES.length - 1] as string;

// ------------------------------------------------------------------------------------ running

/** What became of the rent extension that ends the creation. */
export type RentOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "done"; readonly extension: OwnExtension }
  | { readonly kind: "failed"; readonly error: string };

/**
 * The last step of the creation: extend the treasury's own entries. The treasury exists and works
 * either way, so a failure here is reported with how to do it later, never raised.
 */
async function extendCreated(
  env: CreateEnv,
  plan: CreatePlan,
  payer: Keypair,
  account: string,
  deployedBatch: string | undefined,
  progress: (s: SetupStep) => void,
): Promise<RentOutcome> {
  const days = plan.input.extendDays;
  if (days === undefined) return { kind: "skipped" };
  try {
    const extension = await extendOwnEntries(env.rpc, env.network, payer, account, {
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

/** What exists so far in a run, kept up to date as it goes, so a run that stopped can be explained. */
export interface CreateProgress {
  creationTx?: string;
  batchContract?: string;
  account?: string;
  /** Which deployment's result never showed up, when one did not. */
  unknownIn?: "batch" | "treasury";
}

export interface CreateRun {
  /** The funded account that pays every fee and rent and sends every transaction. */
  readonly deployer: Keypair;
  /** The keys of a keystore, by G address (the command line); empty where the signers are passkeys. */
  readonly keys: ReadonlyMap<string, Keypair>;
  /** Collects the approvals a full setup needs, when the signers are not keystore keys (a browser's passkeys). */
  readonly approve?: Approver;
  /** Register the books with the pool as soon as the account exists (default true). Never done when continuing. */
  readonly register?: boolean;
  /**
   * Finish the creation of this account, which an earlier run left part way: nothing is deployed,
   * the rules already on chain are kept, and the remaining steps run with this run's paying key.
   * The plan must be the same plan (same signers, rules and limits) with this run's key as its
   * paying account. Used by `resumeCreate`.
   */
  readonly continueOn?: string;
  /** Every step as it lands, with its transaction. */
  readonly onStep?: (step: SetupStep) => void;
  /**
   * What stands so far, kept up to date as the run goes: the deployment and the batch contract
   * are there for whoever must explain a run that stopped (the error is thrown, this stays).
   */
  readonly progress?: CreateProgress;
}

export interface CreateOutcome {
  readonly result: SetupResult;
  readonly rent: RentOutcome;
  readonly creationTx?: string;
  readonly batchContract?: string;
  readonly batchTx?: string;
  readonly registered: boolean;
}

/**
 * Send the plan: the batch contract when it deploys one, the account, the rules, the proof of the
 * governance rule and the removal of the bootstrap rule (or a handover), then the rent. A stop
 * after the account exists throws `SetupFailed`, a deployment whose result never showed up throws
 * `DeploymentUnknown`; `run.progress` says what existed by then.
 */
export async function runCreate(
  env: CreateEnv,
  plan: CreatePlan,
  run: CreateRun,
): Promise<CreateOutcome> {
  const progress = run.progress ?? {};
  const note = (s: SetupStep): void => {
    if (s.id === "deploy" && s.txHash) progress.creationTx = s.txHash;
    if ((s.id === "deploy" || s.id === "resume") && s.detail) progress.account = s.detail;
    run.onStep?.(s);
  };
  let batchTx: string | undefined;
  if (plan.input.batch?.kind === "deploy" && run.continueOn === undefined) {
    let dep: Awaited<ReturnType<typeof deployContract>>;
    try {
      dep = await deployContract(env.rpc, env.network, run.deployer, batchWasmHash());
    } catch (e) {
      if (e instanceof DeploymentUnknown) progress.unknownIn = "batch";
      throw e;
    }
    progress.batchContract = dep.contract;
    batchTx = dep.outcome.hash;
    note({
      id: "deploy-batch",
      step: "deployed the batch contract",
      txHash: batchTx,
      detail: dep.contract,
    });
  }
  const register = run.register !== false && run.continueOn === undefined;
  let result: SetupResult;
  try {
    result = await setupSafeTreasury(
      env.rpc,
      env.network,
      createSetupParams(plan, {
        deployer: run.deployer,
        keys: run.keys,
        ...(progress.batchContract ? { batchContract: progress.batchContract } : {}),
        ...(run.approve ? { approve: run.approve } : {}),
        ...(run.continueOn ? { continueOn: run.continueOn } : {}),
        onStep: note,
        ...(register ? { onDeployed: registerOnCreation(env.client()) } : {}),
      }),
    );
  } catch (e) {
    if (e instanceof DeploymentUnknown) progress.unknownIn = "treasury";
    throw e;
  }
  const rent = await extendCreated(
    env,
    plan,
    run.deployer,
    result.account,
    progress.batchContract,
    note,
  );
  return {
    result,
    rent,
    ...(progress.creationTx ? { creationTx: progress.creationTx } : {}),
    ...(progress.batchContract ? { batchContract: progress.batchContract } : {}),
    ...(batchTx ? { batchTx } : {}),
    registered: result.steps.some((s) => s.id === "register"),
  };
}

// ------------------------------------------------------------------------------------ saying it

/**
 * What a person reads when a run stopped: the recovery text for a setup that stopped after the
 * account existed, the where-it-would-be text for a deployment whose result never showed up. Absent
 * for any other error (the caller shows the error itself).
 */
export function explainStop(
  plan: CreatePlan,
  error: unknown,
  progress: CreateProgress,
  opts: { registerSkipped?: boolean; disposableCreator?: boolean } = {},
): string | undefined {
  if (error instanceof SetupFailed) {
    const registered =
      error.steps.some((s) => s.id === "register") || opts.registerSkipped === true;
    return recoveryText(plan, error, {
      ...(progress.creationTx ? { creationTx: progress.creationTx } : {}),
      ...(progress.batchContract ? { batchContract: progress.batchContract } : {}),
      registered,
      ...(opts.disposableCreator ? { disposableCreator: true } : {}),
    });
  }
  if (error instanceof DeploymentUnknown) {
    return unknownDeploymentText(error, progress.unknownIn ?? "treasury");
  }
  return undefined;
}

/** The payout rule of the finished treasury: the one named for the first token. */
export function payoutRuleOf(plan: CreatePlan, result: SetupResult): RuleView | undefined {
  const first = plan.input.tokens[0];
  return result.rules.find((r) => r.name === `payout ${first?.label}`);
}

/** The findings of a result, each message once: the template's warnings and the final read-back overlap. */
export function uniqueFindings(result: SetupResult): SetupResult["findings"] {
  const shown = new Set<string>();
  return result.findings.filter((f) => {
    if (shown.has(f.message)) return false;
    shown.add(f.message);
    return true;
  });
}

/** The rules read back from the chain, one line each, in plain words. */
export function ruleSummary(
  rules: readonly RuleView[],
  plan: CreatePlan,
  account: string,
): string[] {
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

/** The rent paragraph of the result: what was extended and to when, what is shared, or how to do it later. */
export function rentLines(
  rent: RentOutcome,
  account: string,
  days: number | undefined,
  later = `carried extend ${account} --days ${days ?? DEFAULT_HORIZON_DAYS} --key NAME`,
): string[] {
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

/** The rent outcome as data. */
export function rentJson(rent: RentOutcome): Record<string, unknown> {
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

/**
 * What a person does when a deployment's result never showed up: where the contract would be and
 * how to go on. For the treasury, running the same plan again finds that address first.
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

/**
 * What a person does when the setup stopped after the account existed: the account, what finished
 * and exactly what stands. A full setup holds rule 0 with the governance signers under the governance
 * threshold; a handover holds it with the creator's key alone, which a browser throws away when its
 * page closes.
 */
export function recoveryText(
  plan: CreatePlan,
  failure: SetupFailed,
  extra: {
    creationTx?: string;
    batchContract?: string;
    registered: boolean;
    disposableCreator?: boolean;
  },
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
  } else if (extra.disposableCreator) {
    lines.push(
      "  Rule 0 (the bootstrap rule) is still in place and held by the key that paid for the creation. That key exists only in the page that made it and is gone when the page closes, so nobody can use rule 0 after that. THE TREASURY IS NOT SAFE TO FUND until the team's governance removes it.",
      `  To see what is there: carried check ${a}`,
      `  The team's governance signers remove rule 0 with a governance proposal under their own rule: carried govern remove-rule ${a} --rule 0 --key NAME`,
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
