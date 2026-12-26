import { type Keypair, type rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { ContractNotFound, fetchContractWasmHash, type TxOutcome } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import type { Approval } from "./approvals.js";
import { contractIdFromSalt, deploySmartAccount, policiesMap, reliedOn } from "./deploy.js";
import { prepareExecution, submitExecution } from "./execute.js";
import { errorsOf, type Finding, lintRules } from "./linter.js";
import { assertPinned, chainReader, type WasmHashReader } from "./pins.js";
import { draftSmartProposal, type SmartProposal } from "./proposal.js";
import {
  approvalsRequired,
  type PolicyDirectory,
  type RuleView,
  readAccountRules,
  sameScope,
  scopeScVal,
} from "./rules.js";
import { type SignerRef, signerId, signerScVal } from "./signers.js";
import {
  bootstrapRule,
  checkTemplate,
  policyInstalls,
  type RuleSpec,
  TESTNET_POLICIES,
  type TemplateParams,
  THIS_ACCOUNT,
  templateRules,
} from "./template.js";

/** Collects the approvals a proposal needs. The caller decides who signs; the library never holds keys. */
export type Approver = (proposal: SmartProposal, purpose: string) => Promise<Approval[]>;

/** What a step is, for the code that reacts to it; the words of `step` are only for people. */
export type SetupStepId =
  | "deploy-batch"
  | "deploy"
  | "resume"
  | "register"
  | "register-failed"
  | "add-rule"
  | "read-back"
  | "handover"
  | "prove"
  | "remove-rule-0"
  | "final-read-back"
  | "extend";

export interface SetupStep {
  readonly id: SetupStepId;
  readonly step: string;
  readonly txHash?: string;
  readonly detail?: string;
}

export interface SetupResult {
  readonly account: string;
  /** The rules read back from the chain after the last step. */
  readonly rules: readonly RuleView[];
  readonly findings: readonly Finding[];
  readonly steps: readonly SetupStep[];
  /**
   * The latest ledger just before the account was deployed: where its books can begin. For an
   * account an earlier run deployed (and this run continued on), it is the ledger this run began
   * at, which is not where the books begin: that run's deployment was never seen.
   */
  readonly startLedger: number;
  /** True once the bootstrap rule 0 is gone. False in a handover: the account is not safe to fund yet. */
  readonly bootstrapRemoved: boolean;
  /** The id of the governance rule that was added (and, in full mode, proven and used to remove rule 0). */
  readonly governanceRuleId: number;
  /**
   * Set when the setup stopped on purpose after adding the rules (`stopAfterRules`): rule 0 is
   * still in place, held only by the bootstrap signers, and the team's governance must remove it.
   */
  readonly handover?: { readonly bootstrapRuleId: 0; readonly governanceRuleId: number };
}

/** Raised when a setup step would leave the account unable to change itself. */
export class LockoutRefused extends Error {
  constructor(reason: string) {
    super(`Refused to remove the bootstrap rule: ${reason}`);
    this.name = "LockoutRefused";
  }
}

/**
 * Raised when a repeated setup finds the account its salt gives already made and past its first
 * step (or not the account it expects): it is left as it is and named, never built on or doubled.
 */
export class EarlierAccountFound extends Error {
  readonly account: string;
  constructor(account: string, reason: string) {
    super(
      `The account ${account} (the address this plan and key give) already exists, and ${reason} Nothing was sent. Look at it with: carried check ${account}. To make another treasury, change something in the plan (for example its name).`,
    );
    this.name = "EarlierAccountFound";
    this.account = account;
  }
}

/**
 * Raised when setup stops after the account was deployed. The account exists and
 * may hold a bootstrap rule, so everything a person needs to find it again is here:
 * the address, the steps that completed, and the error that stopped the setup
 * (a `LockoutRefused`, a failed transaction, a linter refusal) as `cause`.
 */
export class SetupFailed extends Error {
  readonly account: string;
  readonly steps: readonly SetupStep[];
  /** True once the bootstrap rule was removed; false means rule 0 is still in place. */
  readonly bootstrapRemoved: boolean;
  constructor(
    account: string,
    steps: readonly SetupStep[],
    bootstrapRemoved: boolean,
    cause: unknown,
  ) {
    const raw = cause instanceof Error ? cause.message : String(cause);
    const why = /[.!?]$/.test(raw) ? raw : `${raw}.`;
    super(
      `Setup of ${account} stopped: ${why} The account is deployed${
        bootstrapRemoved ? "" : " and its bootstrap rule 0 is still in place"
      }.`,
      { cause },
    );
    this.name = "SetupFailed";
    this.account = account;
    this.steps = steps;
    this.bootstrapRemoved = bootstrapRemoved;
  }
}

/** How often, and how long apart, a contract that was just deployed is asked for again. */
const UNSEEN_TRIES = 6;
const UNSEEN_PAUSE_MS = 2_000;

/**
 * A public RPC answers from more than one node, and the one asked may not yet hold a contract that
 * was deployed a moment ago. Only for something that reads and sends nothing.
 */
async function onceSeen<T>(read: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (e) {
      if (!(e instanceof ContractNotFound) || i >= UNSEEN_TRIES) throw e;
      await new Promise((resolve) => setTimeout(resolve, UNSEEN_PAUSE_MS));
    }
  }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

/** Addresses compare case-insensitively on their text, hashes and key data as lowercase hex. */
const norm = (text: string): string => text.trim().toUpperCase();

/** Why one rule found on chain differs from the rule a template intends; empty when they are the same. */
function ruleProblems(rule: RuleView, spec: RuleSpec, directory: PolicyDirectory): string[] {
  const problems: string[] = [];
  if (rule.validUntil !== null) problems.push(`rule "${spec.name}" has an expiry`);
  if (!sameSet(rule.signers.map(signerId), spec.signers.map(signerId))) {
    problems.push(`rule "${spec.name}" has a different signer set`);
  }
  if (rule.policies.length !== spec.policies.length) {
    problems.push(
      `rule "${spec.name}" has ${rule.policies.length} policies, expected ${spec.policies.length}`,
    );
    return problems;
  }
  const remaining = [...rule.policies];
  for (const p of spec.policies) {
    const at = remaining.findIndex((q) =>
      p.kind === "threshold"
        ? norm(q.address) === norm(directory.threshold) && q.threshold === p.threshold
        : norm(q.address) === norm(directory.spendingLimit) &&
          q.limit === p.limit &&
          q.periodLedgers === p.periodLedgers,
    );
    if (at < 0) problems.push(`rule "${spec.name}" does not carry the intended ${p.kind} policy`);
    else remaining.splice(at, 1);
  }
  return problems;
}

/**
 * Differences between the rules found on chain and the rules the template intends.
 * Empty means they match. A rule matches a spec only when name, scope, signers and
 * policies all agree, and one rule on chain satisfies at most one spec, so a rule
 * with the right name but another scope or another limit never counts as found.
 */
export function diffRules(
  found: readonly RuleView[],
  intended: readonly RuleSpec[],
  directory: PolicyDirectory,
): string[] {
  const problems: string[] = [];
  const used = new Set<number>();
  for (const spec of intended) {
    const candidates = found.filter(
      (r) => !used.has(r.id) && r.name === spec.name && sameScope(r.scope, spec.scope),
    );
    const exact = candidates.find((r) => ruleProblems(r, spec, directory).length === 0);
    if (exact) {
      used.add(exact.id);
      continue;
    }
    const first = candidates[0];
    if (first) {
      problems.push(...ruleProblems(first, spec, directory));
    } else if (
      found.some((r) => r.name === spec.name) &&
      !found.some((r) => r.name === spec.name && sameScope(r.scope, spec.scope))
    ) {
      problems.push(`rule "${spec.name}" exists but with another scope`);
    } else {
      problems.push(`rule "${spec.name}" was not found`);
    }
  }
  return problems;
}

/**
 * The guard in front of removing the bootstrap rule. It throws unless the account
 * will still have a working way to change itself: a governance rule scoped to the
 * account, unexpired, with a known threshold that its signers can meet, and proven
 * by a real governance call that already succeeded under it.
 */
export function assertSafeToRemoveBootstrap(
  rules: readonly RuleView[],
  account: string,
  ids: { readonly bootstrap: number; readonly governance: number },
  provenGovernance: boolean,
  ledger: number,
): void {
  if (ids.bootstrap === ids.governance) {
    throw new LockoutRefused("the bootstrap rule is the governance rule");
  }
  const gov = rules.find((r) => r.id === ids.governance);
  if (!gov) throw new LockoutRefused("the governance rule does not exist on chain");
  if (!(gov.scope.kind === "call" && gov.scope.contract === account)) {
    throw new LockoutRefused("the governance rule is not scoped to the account itself");
  }
  if (gov.validUntil !== null && gov.validUntil < ledger + 17_280) {
    throw new LockoutRefused("the governance rule expires, so the account could lock itself");
  }
  const needed = approvalsRequired(gov);
  if (needed === null) throw new LockoutRefused("the governance threshold cannot be read");
  if (needed < 1 || needed > gov.signers.length) {
    throw new LockoutRefused("the governance threshold cannot be met by its signers");
  }
  if (!provenGovernance) {
    throw new LockoutRefused("the governance rule has not yet authorized a real call");
  }
}

export interface SetupParams {
  readonly template: TemplateParams;
  /**
   * Who holds rule 0 while the account is set up, and how many of them must approve. The default
   * is the governance signers under the governance threshold. A handover gives the creator alone
   * with threshold 1, because the team's keys are not on this machine.
   */
  readonly bootstrap?: { readonly signers: readonly SignerRef[]; readonly threshold: number };
  /**
   * Stop after the team's rules are added, read back and compared with the template: the
   * governance rule is not proven and rule 0 is not removed. The result carries `handover`.
   */
  readonly stopAfterRules?: boolean;
  /** Pays every fee and submits; need not be a signer. */
  readonly deployer: Keypair;
  readonly approve: Approver;
  readonly wasmHash?: string;
  /** Reads the code of the contracts the treasury relies on; the default asks the network. */
  readonly readWasmHashes?: WasmHashReader;
  /**
   * With the deployer, decides the account's address. When a run is repeated with the same salt
   * after a deployment whose result was never seen, the account is looked up first: one that still
   * holds only the setup rule 0 is continued on, so a repeat never makes a second treasury.
   */
  readonly salt?: Uint8Array;
  /**
   * Continue on this account, which an earlier run (of this plan, by any paying key) deployed and
   * left part way: no deployment is made and the rules already on chain are not added again. The
   * account is read first and refused unless it runs the account code this setup deploys, holds the
   * setup rule 0 as this plan intends, and holds no rule this plan does not intend. Rule 0 is
   * authorized by the approvals `approve` gives, as in a fresh run, so the paying key may be new.
   */
  readonly continueOn?: string;
  /** Reads the account at an address, or says there is none; the default asks the network. The rules read back after the steps come from here too. */
  readonly readAccount?: (
    address: string,
  ) => Promise<{ wasmHash: string; rules: readonly RuleView[] } | undefined>;
  readonly onStep?: (step: SetupStep) => void;
  /**
   * Called as soon as the account exists, with the ledger its books begin at, so the caller can
   * register it with a pool. A failure here is noted and never stops the setup: a treasury that
   * exists is more important than a registration that can be repeated.
   */
  readonly onDeployed?: (info: {
    account: string;
    startLedger: number;
    /** The transaction that deployed the account: the proof of its creation. */
    creationTx: string;
  }) => Promise<void>;
}

/**
 * What a repeated setup finds at the address its salt gives. Nothing there: undefined, deploy as
 * usual. The account it would have made, holding only the setup rule 0 as intended: its address,
 * to continue on. Anything else is refused, because the first run got further than a deployment.
 */
async function earlierAccount(
  server: rpc.Server,
  network: NetworkConfig,
  params: SetupParams,
  bootstrap: ReturnType<typeof bootstrapRule>,
  directory: PolicyDirectory,
): Promise<string | undefined> {
  if (!params.salt) return undefined;
  const address = contractIdFromSalt(network.passphrase, params.deployer.publicKey(), params.salt);
  const found = await (
    params.readAccount ??
    ((a) => readAccountAt(server, network, directory, a, params.deployer.publicKey()))
  )(address);
  if (!found) return undefined;
  const wasmHash = params.wasmHash ?? TESTNET_CONTRACTS.accountWasmHash;
  if (found.wasmHash !== wasmHash) {
    throw new EarlierAccountFound(address, "it does not run the account code this setup deploys.");
  }
  const only = found.rules.length === 1 ? found.rules[0] : undefined;
  const problems =
    only && only.id === 0 && only.scope.kind === "default"
      ? ruleProblems(
          only,
          {
            role: "governance",
            name: only.name,
            scope: only.scope,
            signers: bootstrap.signers,
            policies: [{ kind: "threshold", threshold: bootstrap.threshold }],
          },
          directory,
        )
      : ["it holds more than the setup rule 0"];
  if (problems.length > 0) {
    throw new EarlierAccountFound(
      address,
      `it is not as a fresh deployment of this plan leaves it (${problems.join("; ")}), so an earlier run got further than the deployment.`,
    );
  }
  return address;
}

/**
 * What a run told to continue on an account finds there: the account as the plan intends it
 * part way through (the setup rule 0 as intended, and only rules the plan intends), with the ids of
 * the template rules already added. Anything else is refused, naming what differs.
 */
async function continuedAccount(
  server: rpc.Server,
  network: NetworkConfig,
  params: SetupParams,
  address: string,
  bootstrap: ReturnType<typeof bootstrapRule>,
  intended: readonly RuleSpec[],
  directory: PolicyDirectory,
): Promise<Map<string, number>> {
  const found = await (
    params.readAccount ??
    ((a) => readAccountAt(server, network, directory, a, params.deployer.publicKey()))
  )(address);
  if (!found) throw new EarlierAccountFound(address, "the network has no such account.");
  const wasmHash = params.wasmHash ?? TESTNET_CONTRACTS.accountWasmHash;
  if (found.wasmHash !== wasmHash) {
    throw new EarlierAccountFound(address, "it does not run the account code this setup deploys.");
  }
  const zero = found.rules.find((r) => r.id === 0);
  const problems =
    zero && zero.scope.kind === "default"
      ? ruleProblems(
          zero,
          {
            role: "governance",
            name: zero.name,
            scope: zero.scope,
            signers: bootstrap.signers,
            policies: [{ kind: "threshold", threshold: bootstrap.threshold }],
          },
          directory,
        )
      : ["it has no setup rule 0 any more"];
  const present = new Map<string, number>();
  for (const rule of found.rules) {
    if (rule.id === 0) continue;
    const spec = intended.find((s) => s.name === rule.name && sameScope(rule.scope, s.scope));
    if (!spec) {
      problems.push(`it holds the rule "${rule.name}", which this plan does not intend`);
    } else if (present.has(spec.name)) {
      problems.push(`it holds the rule "${spec.name}" twice`);
    } else {
      problems.push(...ruleProblems(rule, spec, directory));
      present.set(spec.name, rule.id);
    }
  }
  if (problems.length > 0) {
    throw new EarlierAccountFound(
      address,
      `it is not as an unfinished run of this plan leaves it (${problems.join("; ")}).`,
    );
  }
  return present;
}

async function readAccountAt(
  server: rpc.Server,
  network: NetworkConfig,
  directory: PolicyDirectory,
  address: string,
  source: string,
): Promise<{ wasmHash: string; rules: RuleView[] } | undefined> {
  let wasmHash: string;
  try {
    wasmHash = await fetchContractWasmHash(server, address);
  } catch (e) {
    if (e instanceof ContractNotFound) return undefined;
    throw e;
  }
  return { wasmHash, rules: await readAccountRules(server, network, directory, address, source) };
}

/**
 * Create a treasury in the safe shape and leave it with no Default rule. Before anything is sent
 * it checks that every policy, verifier and the batch contract runs the pinned code, and refuses
 * otherwise.
 *
 * Order, and why it cannot lock the account:
 *  1. Deploy. The constructor makes rule 0 (the bootstrap rule) with the governance
 *     signers and governance threshold, so while it exists it is no weaker than
 *     the final governance rule. The account holds no funds yet.
 *  2. Add the governance, payout and batch rules under rule 0. Nothing is removed.
 *  3. Read every rule back and compare it to the template. Any difference stops
 *     the setup with rule 0 still in place.
 *  4. Prove the governance rule: it authorizes a real call on the account (a rename
 *     to the same name). If that fails, stop with rule 0 still in place.
 *  5. Remove rule 0, authorized by the governance rule. The removal itself needs
 *     governance to work, and the guard refuses unless steps 3 and 4 passed.
 *  6. Read back again and lint; refuse to report success on any error.
 * At every point at least one rule can authorize calls to the account.
 *
 * Handover (`bootstrap` with `stopAfterRules`): the team's keys are not here, so rule 0 is held by
 * the bootstrap signers given (the creator alone) and the setup stops after step 3. The governance
 * rule is not proven and rule 0 is not removed: the result has `handover` set and `bootstrapRemoved`
 * false, and the account is NOT safe to fund until the team's governance removes rule 0.
 */
export async function setupSafeTreasury(
  server: rpc.Server,
  network: NetworkConfig,
  params: SetupParams,
): Promise<SetupResult> {
  const directory = params.template.policies ?? TESTNET_POLICIES;
  const warnings = checkTemplate(params.template);
  const steps: SetupStep[] = [];
  const note = (s: SetupStep): void => {
    steps.push(s);
    params.onStep?.(s);
  };
  const payer = params.deployer.publicKey();
  const read = params.readWasmHashes ?? chainReader(server, { fresh: true });

  const bootstrap = bootstrapRule(params.template, params.bootstrap);
  const trusted = [
    ...reliedOn(
      [...params.template.signers, ...(params.bootstrap?.signers ?? [])],
      [
        ...bootstrap.policies,
        ...templateRules(params.template, THIS_ACCOUNT).flatMap((r) =>
          policyInstalls(r, directory),
        ),
      ],
    ),
    ...(params.template.batchContract
      ? [{ address: params.template.batchContract, role: "batch" as const }]
      : []),
  ];
  await assertPinned(read, trusted);
  const continuing = params.continueOn
    ? await continuedAccount(
        server,
        network,
        params,
        params.continueOn,
        bootstrap,
        templateRules(params.template, params.continueOn),
        directory,
      )
    : undefined;
  const resumed = params.continueOn
    ? params.continueOn
    : await earlierAccount(server, network, params, bootstrap, directory);
  let account: string;
  const startLedger = (await server.getLatestLedger()).sequence;
  if (resumed) {
    account = resumed;
    note({
      id: "resume",
      step: continuing
        ? `continued on the unfinished account ${account}: ${continuing.size} rule${continuing.size === 1 ? "" : "s"} already on chain`
        : "continued on the account an earlier run deployed (its deployment was not seen)",
      detail: account,
    });
  } else {
    const deployed = await deploySmartAccount(server, network, params.deployer, {
      wasmHash: params.wasmHash ?? TESTNET_CONTRACTS.accountWasmHash,
      signers: bootstrap.signers,
      policies: bootstrap.policies,
      readWasmHashes: read,
      ...(params.salt ? { salt: params.salt } : {}),
    });
    account = deployed.account;
    note({
      id: "deploy",
      step: "deploy account with bootstrap rule 0",
      txHash: deployed.outcome.hash,
      detail: account,
    });
    if (params.onDeployed) {
      try {
        await params.onDeployed({
          account,
          startLedger,
          creationTx: deployed.outcome.hash,
        });
        note({
          id: "register",
          step: "registered the treasury for books",
          detail: `from its creation (transaction ${deployed.outcome.hash})`,
        });
      } catch (e) {
        note({
          id: "register-failed",
          step: "could not register the treasury for books (it can be registered later)",
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  const call = async (
    fn: string,
    args: xdr.ScVal[],
    ruleId: number,
    purpose: string,
  ): Promise<TxOutcome> => {
    const { proposal } = await onceSeen(() =>
      draftSmartProposal(server, network, {
        account,
        call: { contract: account, function: fn, args },
        ruleIds: ruleId,
        sourceAccount: payer,
      }),
    );
    const approvals = await params.approve(proposal, purpose);
    const ready = await prepareExecution(server, proposal, approvals, {
      payer,
      readWasmHashes: read,
    });
    const out = await submitExecution(server, ready, params.deployer);
    if (out.status !== "SUCCESS") throw new Error(`${purpose} failed on chain (${out.hash})`);
    return out;
  };

  let bootstrapRemoved = false;
  try {
    const intended = templateRules(params.template, account);
    const ruleIds = new Map<string, number>();
    for (const spec of intended) {
      const already = continuing?.get(spec.name);
      if (already !== undefined) {
        ruleIds.set(spec.name, already);
        continue;
      }
      const out = await call(
        "add_context_rule",
        [
          scopeScVal(spec.scope),
          xdrString(spec.name),
          voidVal(),
          vec(spec.signers.map(signerScVal)),
          policiesMap(policyInstalls(spec, directory)),
        ],
        0,
        `add rule ${spec.name}`,
      );
      const id = out.returnValue
        ? Number((scValToNative(out.returnValue) as { id: number }).id)
        : -1;
      if (id < 0) throw new Error(`The account did not return an id for rule ${spec.name}`);
      ruleIds.set(spec.name, id);
      note({ id: "add-rule", step: `add rule "${spec.name}" (id ${id})`, txHash: out.hash });
    }

    const readRules = async (): Promise<RuleView[]> =>
      params.readAccount
        ? [...((await params.readAccount(account))?.rules ?? [])]
        : readAccountRules(server, network, directory, account, payer);
    const afterAdd = await readRules();
    const problems = diffRules(afterAdd, intended, directory);
    if (problems.length > 0) {
      throw new Error(
        `The rules on chain do not match the template; rule 0 was kept: ${problems.join("; ")}`,
      );
    }
    note({
      id: "read-back",
      step: "read back and compare every rule with the template",
      detail: `${afterAdd.length} rules match`,
    });

    const governance = intended.find((s) => s.role === "governance") as RuleSpec;
    const governanceId = ruleIds.get(governance.name) as number;
    if (params.stopAfterRules) {
      const ledger = (await server.getLatestLedger()).sequence;
      const findings = lintRules(afterAdd, {
        account,
        batchContracts: params.template.batchContract ? [params.template.batchContract] : [],
        ledger,
      });
      note({
        id: "handover",
        step: "stopped for handover: rule 0 is still in place, the governance rule is not yet proven",
      });
      return {
        account,
        rules: afterAdd,
        findings: [...warnings, ...findings],
        steps,
        startLedger,
        bootstrapRemoved: false,
        governanceRuleId: governanceId,
        handover: { bootstrapRuleId: 0, governanceRuleId: governanceId },
      };
    }
    const proof = await call(
      "update_context_rule_name",
      [u32(governanceId), xdrString(governance.name)],
      governanceId,
      "prove the governance rule",
    );
    note({ id: "prove", step: "governance rule authorizes a real call", txHash: proof.hash });

    const ledger = (await server.getLatestLedger()).sequence;
    assertSafeToRemoveBootstrap(
      afterAdd,
      account,
      { bootstrap: 0, governance: governanceId },
      true,
      ledger,
    );
    const removed = await call(
      "remove_context_rule",
      [u32(0)],
      governanceId,
      "remove the bootstrap rule",
    );
    bootstrapRemoved = true;
    note({
      id: "remove-rule-0",
      step: "remove bootstrap rule 0 under the governance rule",
      txHash: removed.hash,
    });

    const finalRules = await readRules();
    const findings = lintRules(finalRules, {
      account,
      batchContracts: params.template.batchContract ? [params.template.batchContract] : [],
      ledger: (await server.getLatestLedger()).sequence,
    });
    const bad = errorsOf(findings);
    if (bad.length > 0)
      throw new Error(
        `The finished treasury fails the linter: ${bad.map((f) => f.message).join("; ")}`,
      );
    if (finalRules.some((r) => r.scope.kind === "default"))
      throw new Error("A Default rule is still present");
    const finalProblems = diffRules(finalRules, intended, directory);
    if (finalProblems.length > 0)
      throw new Error(`The final rules differ from the template: ${finalProblems.join("; ")}`);
    note({
      id: "final-read-back",
      step: "final read back: no Default rule, template rules intact, linter clean",
    });

    return {
      account,
      rules: finalRules,
      findings: [...warnings, ...findings],
      steps,
      startLedger,
      bootstrapRemoved: true,
      governanceRuleId: governanceId,
    };
  } catch (e) {
    throw new SetupFailed(account, steps, bootstrapRemoved, e);
  }
}
