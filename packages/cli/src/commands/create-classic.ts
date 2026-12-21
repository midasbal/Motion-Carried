import { readFileSync, statSync } from "node:fs";
import {
  assertSigningAllowed,
  buildClassicCreateTransaction,
  type ClassicCreateInput,
  type ClassicCreatePlan,
  ClassicCreateRefused,
  checkClassicAccount,
  chooseMarketFee,
  classicCreateToken,
  containsSecretSeed,
  planClassicCreate,
  readBaseReserve,
  readClassicCreateCurrent,
  renderCheck,
  submitRetrying,
} from "@motion-carried/core";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import type { Ctx } from "../context.js";
import { describeKey, keysDirectory } from "../keystore.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import { treasuryAdd } from "./check.js";
import type { Command } from "./command.js";
import { emit, POOL_PRIVACY_NOTE } from "./shared.js";

const MAX_FILE_BYTES = 64 * 1024;

/** The one complete example every missing-input error ends with. */
export const CREATE_CLASSIC_EXAMPLE =
  "carried treasury create classic --key ops --signer ana --signer GBOB... --signer GCARL... --signer GBACKUP...";

/** The fields a treasury file may hold: the same as the flags, nothing else. */
const FILE_FIELDS = new Set([
  "key",
  "account",
  "signers",
  "masterWeight",
  "low",
  "medium",
  "high",
  "name",
]);

/** Fields of the file of the other create command, named in the refusal when one is found here. */
const SMART_FILE_FIELDS = new Set([
  "signer",
  "signer-classic",
  "member-key",
  "governance-threshold",
  "payout-threshold",
  "token",
  "tokens",
  "token-label",
  "limit",
  "no-limit",
  "period",
  "batch",
  "batch-contract",
  "days",
  "no-extend",
]);

export interface ParsedClassicSigner {
  readonly key: string;
  readonly weight: number;
  /** The keystore name, when the signer was given by name. */
  readonly label?: string;
}

/**
 * One signer of a classic multisig: `NAME:WEIGHT` (a key in the keystore) or `G...:WEIGHT` (someone
 * else's public key). The weight may be left out and is then 1. A classic signer is a plain key:
 * there is no verifier and no delegation here.
 */
export function parseClassicSigner(text: string, keysDir: string): ParsedClassicSigner {
  const t = text.trim();
  const at = t.lastIndexOf(":");
  const hasWeight = at > 0 && /^\d+$/.test(t.slice(at + 1));
  const body = hasWeight ? t.slice(0, at) : t;
  const weight = hasWeight ? Number(t.slice(at + 1)) : 1;
  if (at > 0 && !hasWeight && !StrKey.isValidEd25519PublicKey(t)) {
    throw new UsageError(
      `"${t}" is not a signer. Write NAME:WEIGHT or G...:WEIGHT, for example ana:1 or ${Keypair.random().publicKey()}:1 (the weight is a whole number from 1 to 255).`,
    );
  }
  if (StrKey.isValidEd25519PublicKey(body)) return { key: body, weight };
  if (/^(ed25519|delegated):/.test(body)) {
    throw new UsageError(
      `"${t}": a classic multisig takes plain keys, written G...:WEIGHT. The ed25519: and delegated: forms are for a smart treasury.`,
    );
  }
  if (/^[A-Z0-9]{56}$/.test(body)) {
    throw new UsageError(`"${body}" is not a valid G address (check it for a typing mistake).`);
  }
  try {
    const info = describeKey(keysDir, body);
    return { key: info.publicKey, weight, label: body };
  } catch {
    throw new UsageError(
      `"${body}" is neither a G address nor a key in the keystore. Make a key with carried key new ${body}, or give the signer's G address.`,
    );
  }
}

interface FileSigner {
  readonly key?: unknown;
  readonly name?: unknown;
  readonly weight?: unknown;
}

/** Read a treasury file: JSON with the fields of the flags. Anything unknown is refused. */
export function readTreasuryFile(path: string): Record<string, unknown> {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new UsageError(`Cannot read ${path}: no such file.`);
  }
  if (size > MAX_FILE_BYTES) throw new UsageError(`${path} is too large for a treasury file.`);
  const text = readFileSync(path, "utf8");
  if (containsSecretSeed(text)) {
    throw new UsageError(
      `${path} contains something that looks like a secret key. A treasury file holds public addresses and key names only.`,
    );
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new UsageError(`${path} is not valid JSON.`);
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) {
    throw new UsageError(`${path} must hold one JSON object.`);
  }
  for (const k of Object.keys(j)) {
    if (!FILE_FIELDS.has(k)) {
      throw new UsageError(
        `${path}: "${k}" is not a field of a treasury file. The fields are ${[...FILE_FIELDS].join(", ")}.${SMART_FILE_FIELDS.has(k) ? ` "${k}" belongs to the file of carried treasury create smart, which spells its fields like its flags.` : ""}`,
      );
    }
  }
  return j as Record<string, unknown>;
}

const numberField = (v: unknown, name: string): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "number") throw new UsageError(`"${name}" must be a number.`);
  return v;
};

export interface ResolvedCreateClassic {
  readonly key?: string;
  readonly account?: string;
  readonly signers: readonly ParsedClassicSigner[];
  readonly masterWeight?: number;
  readonly low?: number;
  readonly medium?: number;
  readonly high?: number;
  readonly name?: string;
}

/** Flags and the optional file, flags winning, into one validated description. */
export function resolveCreateClassic(
  options: Record<string, string | number | boolean | string[] | undefined>,
  keysDir: string,
): ResolvedCreateClassic {
  const file = options.file ? readTreasuryFile(options.file as string) : {};
  const flagSigners = (options.signer as string[] | undefined) ?? [];
  let signers: ParsedClassicSigner[];
  if (flagSigners.length > 0) {
    signers = flagSigners.map((s) => parseClassicSigner(s, keysDir));
  } else {
    const list = file.signers;
    if (list !== undefined && !Array.isArray(list)) {
      throw new UsageError('"signers" in the treasury file must be a list.');
    }
    signers = ((list as unknown[] | undefined) ?? []).map((s) => {
      if (typeof s === "string") return parseClassicSigner(s, keysDir);
      if (typeof s !== "object" || s === null || Array.isArray(s)) {
        throw new UsageError(
          'Each signer in the file is a text such as "ana:1" or an object with "key" (or "name") and "weight".',
        );
      }
      const o = s as FileSigner;
      const who = typeof o.key === "string" ? o.key : typeof o.name === "string" ? o.name : "";
      if (who === "") throw new UsageError('Each signer in the file needs a "key" or a "name".');
      const w = o.weight === undefined ? 1 : o.weight;
      if (typeof w !== "number") throw new UsageError('A signer\'s "weight" must be a number.');
      return parseClassicSigner(`${who}:${w}`, keysDir);
    });
  }
  const pick = (flag: string, field: string): number | undefined =>
    (options[flag] as number | undefined) ?? numberField(file[field], field);
  const str = (flag: string, field: string): string | undefined => {
    const v = (options[flag] as string | undefined) ?? file[field];
    if (v !== undefined && typeof v !== "string") throw new UsageError(`"${field}" must be text.`);
    return v;
  };
  const key = str("key", "key");
  const account = str("account", "account");
  const name = str("name", "name");
  const masterWeight = pick("master-weight", "masterWeight");
  const low = pick("low", "low");
  const medium = pick("medium", "medium");
  const high = pick("high", "high");
  return {
    ...(key !== undefined ? { key } : {}),
    ...(account !== undefined ? { account } : {}),
    signers,
    ...(masterWeight !== undefined ? { masterWeight } : {}),
    ...(low !== undefined ? { low } : {}),
    ...(medium !== undefined ? { medium } : {}),
    ...(high !== undefined ? { high } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

/** Refuse --yes and --expect when the plan carries a critical finding: the id is typed on a terminal. */
export function criticalGate(
  plan: Pick<ClassicCreatePlan, "findings">,
  opts: { yes?: boolean; expect?: string },
): void {
  const critical = plan.findings.filter((f) => f.severity === "critical");
  if (critical.length > 0 && (opts.yes || opts.expect !== undefined)) {
    throw new UsageError(
      `--yes and --expect are not accepted: the plan carries ${critical.length === 1 ? "a critical finding" : `${critical.length} critical findings`} (${critical.map((f) => f.code).join(", ")}). Read it above and run this on a terminal, typing the confirmation code.`,
    );
  }
}

/** The plan as the screen prints it: lines, then findings by severity. */
export function renderCreatePlan(plan: ClassicCreatePlan, notes: readonly string[] = []): string {
  const l = [...plan.lines];
  if (notes.length > 0) l.push("", ...notes.map((n) => `NOTE ${n}`));
  if (plan.findings.length > 0) {
    l.push("", "Findings:");
    for (const f of plan.findings) {
      l.push(
        `  ${f.severity === "critical" ? "CRITICAL" : f.severity === "warning" ? "WARNING " : "NOTE    "} ${f.message}`,
      );
    }
  }
  return `${l.join("\n")}\n`;
}

/** Horizon's result codes, in plain words, when a submit is refused. */
function submitError(e: unknown): Error {
  const codes = (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response
    ?.data?.extras?.result_codes;
  if (codes === undefined) return e instanceof Error ? e : new Error(String(e));
  const text = JSON.stringify(codes);
  return new Error(
    `The network refused the transaction: ${text}. Nothing changed on the account${/bad_seq/.test(text) ? " (another transaction used its sequence number first; run the command again)" : ""}.`,
  );
}

async function missingAccounts(ctx: Ctx, keys: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const k of keys) {
    try {
      await ctx.horizon().loadAccount(k);
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) out.push(k);
    }
  }
  return out;
}

export const treasuryCreateClassic: Command = {
  name: "treasury create classic",
  summary:
    "Turn a funded single-key account into an M of N multisig treasury (testnet), after a plan and a typed confirmation",
  usage:
    "carried treasury create classic --key NAME --signer NAME:WEIGHT|G...:WEIGHT ... [--medium N] [--high N] [--low N] [--master-weight N]",
  description:
    "The account is the one the key NAME holds: it must already exist, hold some XLM and have that one key as its only signer. The command adds the signers you name and sets the account's own weight and the three thresholds, in ONE transaction signed now by that key, and shows the plan first. It refuses, before anything is sent, a plan whose thresholds the signers cannot reach (nobody could then sign a payment or change the signers), weights outside 1 to 255, a repeated signer, an account that is already a multisig, and an account that cannot pay the reserve (each signer holds 0.5 XLM). Defaults: the account's own key keeps weight 0 (it stops signing; --master-weight keeps it as a signer), medium and high are a strict majority of the total weight, and low is the same as medium, because a low-threshold signer can use up the account's next sequence number and so cancel any prepared transaction (give --low 1 to allow that on purpose). The plan names what losing one key would do; a plan where losing one key makes the signers impossible to change carries a CRITICAL finding, and then --yes and --expect are refused and the confirmation code is typed on a terminal. The plan prints a confirmation code, a hash of the whole transaction (account, sequence number, fee, how long it stays valid and every operation): a person types it, a script names it with --expect, and a code shown for one plan confirms no other. --dry-run prints it too; pin the fee with --fee so it does not move between the dry run and the real one. Signers are written NAME:WEIGHT (a key in the keystore) or G...:WEIGHT (someone else's public key); the weight is 1 when left out. --file treasury.json holds the same fields (key, signers, masterWeight, low, medium, high, name); flags win. --dry-run prints the plan and stops. Afterwards it prints the account's check and remembers the treasury on this machine. Nothing moves except the fee and the signer reserve; the account's balances, history and settings stay as they are. Testnet only: mainnet is refused at the signing call.",
  positionals: [],
  options: {
    signer: {
      type: "list",
      value: "NAME:WEIGHT|G...:WEIGHT",
      help: "a signer to add, repeatable (weight 1 to 255, 1 when left out)",
    },
    "master-weight": {
      type: "number",
      value: "N",
      help: "weight the account's own key keeps (default 0: it stops signing)",
    },
    low: {
      type: "number",
      value: "N",
      help: "low threshold (default: the same as medium)",
    },
    medium: {
      type: "number",
      value: "N",
      help: "medium threshold: payments (default: half of four or more equal signers, rounded up; else a strict majority of the total weight)",
    },
    high: {
      type: "number",
      value: "N",
      help: "high threshold: changing signers and thresholds (default: one more than medium for four or more equal signers, else a strict majority)",
    },
    account: {
      type: "string",
      value: "G...",
      help: "the account, as a check: it must be the address of --key (the account's own key signs this)",
    },
    file: {
      type: "string",
      value: "FILE",
      help: "a JSON treasury file with the same fields as these flags; flags win",
    },
    name: { type: "string", value: "NAME", help: "a name for it, kept only on this machine" },
    fee: {
      type: "string",
      value: "STROOPS",
      help: "fee per operation in stroops to offer (default: 1.5 times the recent 90th percentile; the network charges only what the ledger needs)",
    },
    "dry-run": { type: "boolean", help: "print the plan and stop; nothing is signed or sent" },
    "payees-dir": {
      type: "string",
      value: "DIR",
      help: "where local data is kept (its parent holds the treasury list)",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    CREATE_CLASSIC_EXAMPLE,
    "carried treasury create classic --file treasury.json --expect 6WHRYJBQ",
    "carried treasury create classic --key ops --signer ana --signer bob --dry-run",
  ],
  async run(args, ctx) {
    const o = args.options;
    const dryRun = o["dry-run"] === true;
    const keysDir = keysDirectory(o["keys-dir"] as string | undefined);
    const spec = resolveCreateClassic(o, keysDir);
    const keyName = spec.key;
    if (spec.signers.length === 0) {
      throw new UsageError(
        `No signers. Name the keys that will sign, for example:\n  ${CREATE_CLASSIC_EXAMPLE}\nOr put them in a treasury file (--file treasury.json).`,
      );
    }
    if (!dryRun) assertSigningAllowed(ctx.network);

    // The account is the signing key's address. A named key gives it without the passphrase.
    let account: string;
    let stdinSigner: Awaited<ReturnType<typeof loadSigner>> | undefined;
    const keyOptions = { ...o, ...(keyName !== undefined ? { key: keyName } : {}) };
    if (o["key-stdin"] === true) {
      stdinSigner = await loadSigner(keyOptions, ctx.network, ctx.io);
      account = stdinSigner.keypair.publicKey();
    } else if (keyName !== undefined) {
      try {
        account = describeKey(keysDir, keyName).publicKey;
      } catch {
        throw new UsageError(
          `There is no key named "${keyName}" in the keystore. Make one with carried key new ${keyName}.`,
        );
      }
    } else {
      throw new UsageError(
        `This command signs with the account's own key, so it needs one: --key NAME (carried key list). For example:\n  ${CREATE_CLASSIC_EXAMPLE}`,
      );
    }
    if (spec.account !== undefined && spec.account !== account) {
      throw new UsageError(
        `--account ${spec.account} is not the address of the key (${account}). This command changes the account that the signing key holds and signs with that key: a different account is refused.`,
      );
    }

    let current: Awaited<ReturnType<typeof readClassicCreateCurrent>>;
    try {
      current = await readClassicCreateCurrent(ctx.horizon(), account);
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) {
        throw new UsageError(
          `${account} does not exist on the ${ctx.network.name}: it must be funded first (on the test network, with Friendbot).`,
        );
      }
      throw e;
    }
    const fee = await chooseMarketFee(ctx.horizon(), o.fee as string | undefined);
    const input: ClassicCreateInput = {
      account,
      signers: spec.signers,
      ...(spec.masterWeight !== undefined ? { masterWeight: spec.masterWeight } : {}),
      ...(spec.low !== undefined ? { low: spec.low } : {}),
      ...(spec.medium !== undefined ? { medium: spec.medium } : {}),
      ...(spec.high !== undefined ? { high: spec.high } : {}),
    };
    let plan: ClassicCreatePlan;
    try {
      plan = planClassicCreate(input, current, {
        baseReserveStroops: await readBaseReserve(ctx.horizon()),
        baseFee: fee.baseFee,
      });
    } catch (e) {
      if (e instanceof ClassicCreateRefused) throw new UsageError(e.message);
      throw e;
    }
    const missing = await missingAccounts(
      ctx,
      plan.signers.filter((s) => !s.master).map((s) => s.key),
    );
    const notes = [
      `The fee is offered at ${fee.baseFee} stroops per operation (${fee.basis}); the account pays it now, and the network charges only what the ledger needs.`,
      ...(missing.length > 0
        ? [
            `${missing.length === 1 ? "This signer has" : "These signers have"} no account on the ledger yet: ${missing.join(", ")}. A key needs no account to sign, so that is fine for a key kept only for signing; check the address${missing.length === 1 ? "" : "es"} if ${missing.length === 1 ? "it was" : "they were"} meant to be funded.`,
          ]
        : []),
    ];
    const token = classicCreateToken(plan, {
      sequence: current.info.sequence,
      baseFee: fee.baseFee,
    });
    ctx.io.err(
      `${POOL_PRIVACY_NOTE}\n\n${renderCreatePlan(plan, notes)}\nConfirmation code ${token}: it is a hash of this exact transaction (account, sequence number, fee, validity and every operation), so it confirms this plan and no other. The code covers a fee of ${fee.baseFee} stroops per operation: pin it with --fee ${fee.baseFee} to use this code in a later run.\n`,
    );
    if (dryRun) {
      emit(ctx, "Dry run: nothing was signed or sent.", {
        dryRun: true,
        token,
        fee: fee.baseFee,
        account,
        network: ctx.network.name,
        signers: plan.signers,
        thresholds: plan.thresholds,
        findings: plan.findings,
        steps: plan.steps,
      });
      return 0;
    }
    criticalGate(plan, o);
    if (o.expect !== undefined && o.expect !== token) {
      throw new UsageError(
        `--expect ${o.expect} does not match: this plan's code is ${token}, at a fee of ${fee.baseFee} stroops per operation. Nothing was sent. The code covers the fee: pin --fee N, the fee the dry run printed, to use the dry run's code.`,
      );
    }
    await confirmAction(
      {
        verb: "create",
        token,
        governance: true,
        reasons: ["it changes who controls the account"],
        question: `Make ${account} a multisig account with the signers above? This cannot be undone without the signers' approval.`,
      },
      o,
      ctx.io,
    );

    const signer = stdinSigner ?? (await loadSigner(keyOptions, ctx.network, ctx.io));
    if (signer.keypair.publicKey() !== account) {
      throw new UsageError("The key that was opened is not the key of the account. Nothing sent.");
    }
    // Read the sequence again right before building: the plan may be minutes old.
    const fresh = await readClassicCreateCurrent(ctx.horizon(), account);
    const shape = (c: typeof current): string =>
      JSON.stringify([c.info.signers, c.info.thresholds, c.balanceStroops > 0n]);
    if (
      shape(fresh) !== shape(current) ||
      classicCreateToken(plan, { sequence: fresh.info.sequence, baseFee: fee.baseFee }) !== token
    ) {
      throw new UsageError(
        "The account changed while the plan was on the screen. Nothing was sent: run the command again.",
      );
    }
    const tx = buildClassicCreateTransaction(plan, {
      sequence: fresh.info.sequence,
      networkPassphrase: ctx.network.passphrase,
      baseFee: fee.baseFee,
    });
    tx.sign(signer.keypair);
    let hash: string;
    try {
      hash = (await submitRetrying(ctx.horizon(), tx)).hash;
    } catch (e) {
      throw submitError(e);
    }

    const after = await checkClassicAccount(ctx.horizon(), account);
    const t = after.categories.map((c) => c.threshold);
    const matches =
      t[0] === plan.thresholds.low &&
      t[1] === plan.thresholds.medium &&
      t[2] === plan.thresholds.high;
    let saved = false;
    try {
      const quiet: Ctx = {
        ...ctx,
        json: false,
        io: { ...ctx.io, out: () => undefined, err: () => undefined },
      };
      await treasuryAdd.run(
        {
          positionals: [account],
          options: {
            yes: true,
            ...(spec.name ? { name: spec.name } : {}),
            ...(o["payees-dir"] ? { "payees-dir": o["payees-dir"] } : {}),
          },
        },
        quiet,
      );
      saved = true;
    } catch {
      ctx.io.err(
        `NOTE  The treasury could not be remembered here. Run: carried treasury add ${account}\n`,
      );
    }
    const link =
      ctx.network.name === "testnet" ? `https://stellar.expert/explorer/testnet/tx/${hash}` : hash;
    emit(
      ctx,
      `${matches ? "Done" : "The transaction succeeded but the account does not read back as planned: check the check below"}. ${account} is now a multisig account (transaction ${hash}).\n${link}\n\n${renderCheck(after)}\n${saved ? `\nRemembered on this machine${spec.name ? ` as ${spec.name}` : ""}.` : ""}\nNext: fund it and make payouts with carried propose classic --treasury ${account} ...; change signers with carried govern classic.`,
      {
        account,
        network: ctx.network.name,
        transaction: hash,
        explorer: link,
        signers: plan.signers,
        thresholds: plan.thresholds,
        matchesPlan: matches,
        findings: plan.findings,
        check: after,
        saved,
      },
    );
    return matches ? 0 : 1;
  },
};
