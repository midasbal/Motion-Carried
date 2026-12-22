import {
  assertSigningAllowed,
  type CreateEnv,
  type CreateInput,
  type CreateOutcome,
  type CreateProgress,
  CreateStopped,
  DEFAULT_HORIZON_DAYS,
  delegatedSigner,
  explainStop,
  handoverInstructions,
  type PlanSigner,
  type PlanToken,
  type PreparedCreate,
  payoutRuleOf,
  planClassicMember,
  prepareCreate,
  readContractDecimals,
  rentJson,
  rentLines,
  requirementText,
  ruleSummary,
  runCreate,
  type SetupStep,
  signingKeyNames,
  TESTNET_CONTRACTS,
  TESTNET_READ_SOURCE,
  uniqueFindings,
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

/** What the shared creation code reads and writes, from this command's context. */
const createEnv = (ctx: Ctx): CreateEnv => ({
  network: ctx.network,
  rpc: ctx.rpc(),
  horizon: ctx.horizon(),
  client: () => ctx.client(false),
});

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
  input: CreateInput;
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
  let batch: NonNullable<CreateInput["batch"]> | undefined;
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
    const env = createEnv(ctx);
    let prepared: PreparedCreate;
    try {
      prepared = await prepareCreate(env, input);
    } catch (e) {
      if (e instanceof CreateStopped) throw new UsageError(e.message);
      throw e;
    }
    const { plan } = prepared;
    ctx.io.err(`${POOL_PRIVACY_NOTE}\n\n${prepared.text}\n\n`);
    if (prepared.short) throw new UsageError(prepared.short);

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
    const payerKey = keys.get(input.deployer.address) as Keypair;

    const network = ctx.network.name;
    const dir = payeesDirectory(o["payees-dir"] as string | undefined);
    const noRegister = o["no-register"] === true;
    const marks: CreateProgress = {};
    const onStep = (s: SetupStep): void => {
      ctx.io.err(`  done: ${stepLine(network, s)}\n`);
      if ((s.id === "deploy" || s.id === "resume") && s.detail) {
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
    let outcome: CreateOutcome;
    try {
      outcome = await runCreate(env, plan, {
        deployer: payerKey,
        keys,
        register: !noRegister,
        onStep,
        progress: marks,
      });
    } catch (e) {
      const text = explainStop(plan, e, marks, { registerSkipped: noRegister });
      if (text) ctx.io.err(`\n${text}\n`);
      throw e;
    }
    const { result, rent, batchTx, registered } = outcome;
    const creationTx = outcome.creationTx;
    const batchContract = outcome.batchContract;
    const payoutRule = payoutRuleOf(plan, result);
    const signerName =
      plan.input.signers.find((s) => s.keyName)?.keyName ?? input.deployer.keyName ?? "NAME";
    const complete = result.bootstrapRemoved;
    // The template's warnings and the final read-back's findings overlap: each is shown once.
    const unique = uniqueFindings(result);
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
          ...(registered || noRegister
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
        : noRegister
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
