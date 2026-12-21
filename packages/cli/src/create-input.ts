// How `carried treasury create smart` takes its inputs: flags, or a small JSON file with the same
// fields (flags win), merged into one description before anything is read from the chain.
import { readFileSync, statSync } from "node:fs";
import { containsSecretSeed, PERIOD_DAY_LEDGERS, PERIOD_WEEK_LEDGERS } from "@motion-carried/core";
import { type Options, type Parsed, UsageError } from "./args.js";

/** One token's payout rule, as typed: the limit is in whole units and is read against the token's own decimals later. */
export interface RawToken {
  readonly contract?: string;
  readonly label?: string;
  readonly limit?: string;
  readonly noLimit?: boolean;
  readonly period?: string;
  readonly threshold?: number;
}

export interface RawCreate {
  readonly name?: string;
  readonly signers: readonly string[];
  readonly classic: readonly string[];
  readonly memberKeys: readonly string[];
  readonly governanceThreshold?: number;
  readonly payoutThreshold?: number;
  readonly tokens: readonly RawToken[];
  readonly batch: boolean;
  readonly batchContract?: string;
  readonly key?: string;
  /** Days the treasury's own entries are extended to at the end; absent means the default. */
  readonly extendDays?: number;
  /** True when the extension is skipped. */
  readonly noExtend: boolean;
}

export const CREATE_OPTIONS = {
  file: {
    type: "string",
    value: "PATH",
    help: "a JSON file with the same fields as these options (flags win over the file); see the description",
  },
  name: {
    type: "string",
    value: "TEXT",
    help: "a name for the treasury, kept on this machine only",
  },
  signer: {
    type: "list",
    value: "SIGNER",
    help: "a signer, repeatable: a key name from carried key list, ed25519:G... (someone else's key), delegated:G... (an account that authorizes for itself) or the passkey:... line of the web app's passkey page",
  },
  "signer-classic": {
    type: "list",
    value: "G...",
    help: "a classic multisig account as ONE signer, repeatable; its own keys, weights and medium threshold decide whether it approves. Nothing moves: the account stays where it is",
  },
  "member-key": {
    type: "list",
    value: "NAME",
    help: "a keystore key that signs for a delegated or classic member signer (so this machine can finish the setup), repeatable",
  },
  "governance-threshold": {
    type: "number",
    value: "N",
    help: "approvals that rule changes need (default: one more than payouts, at most the signer count)",
  },
  "payout-threshold": {
    type: "number",
    value: "N",
    help: "approvals that payouts need (default: half of four or more signers, rounded up; else a strict majority)",
  },
  token: {
    type: "string",
    value: "C...",
    help: "the token a payout rule covers (default: XLM). For several tokens use a file",
  },
  "token-label": {
    type: "string",
    value: "TEXT",
    help: "short name of that token for the rule name, at most 13 bytes (default XLM for XLM; required for another token)",
  },
  limit: {
    type: "string",
    value: "AMOUNT",
    help: "the most the payout rule lets out per period, in whole units of the token (12.5 is twelve and a half)",
  },
  "no-limit": {
    type: "boolean",
    help: "create the payout rule WITHOUT a spending limit (the plan warns)",
  },
  period: {
    type: "string",
    value: "day|week|N",
    help: "the window of the limit: day (default), week, or a number of ledgers (about five seconds each)",
  },
  batch: {
    type: "boolean",
    help: "also add a rule for the batch payout contract (many payees in one transaction); deploys the stateless batch contract from its pinned code first",
  },
  "batch-contract": {
    type: "string",
    value: "C...",
    help: "use this already deployed batch contract instead of deploying one (implies --batch)",
  },
  days: {
    type: "number",
    value: "N",
    help: "extend the treasury's own entries to N days from creation as the last step (default 90); a new account's instance lives only 7 days and its stored data 30",
  },
  "no-extend": {
    type: "boolean",
    help: "do not extend the treasury's rent at the end (carried extend does it later; a new treasury lapses within a week otherwise)",
  },
  "no-register": {
    type: "boolean",
    help: "do not ask the pool to keep this treasury's books from its creation (register later with carried treasury register)",
  },
  "same-passphrase": {
    type: "boolean",
    help: "read or ask the keystore passphrase once and use it for every key (otherwise each key asks, or with --passphrase-stdin takes the next line)",
  },
  "payees-dir": {
    type: "string",
    value: "DIR",
    help: "where local data is kept (its parent holds the treasury list)",
  },
} as const satisfies Options;

const FILE_KEYS = new Set([
  "name",
  "signer",
  "signer-classic",
  "member-key",
  "governance-threshold",
  "payout-threshold",
  "token",
  "token-label",
  "limit",
  "no-limit",
  "period",
  "batch",
  "batch-contract",
  "key",
  "days",
  "no-extend",
  "tokens",
]);
/** The fields only the classic create command's file knows, named in the refusal when one is found here. */
const CLASSIC_FILE_FIELDS = new Set([
  "signers",
  "masterWeight",
  "low",
  "medium",
  "high",
  "account",
]);

/** Large enough for any treasury a person writes by hand; the classic reader has the same cap. */
const MAX_FILE_BYTES = 64 * 1024;

const TOKEN_KEYS = new Set(["token", "label", "limit", "no-limit", "period", "threshold"]);

const list = (v: unknown, what: string): string[] => {
  if (v === undefined) return [];
  if (typeof v === "string") return [v];
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  throw new UsageError(`In the file, "${what}" must be a text or a list of texts.`);
};

const text = (v: unknown, what: string): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  throw new UsageError(`In the file, "${what}" must be text.`);
};

const count = (v: unknown, what: string): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === "number") return v;
  throw new UsageError(`In the file, "${what}" must be a number.`);
};

const flag = (v: unknown, what: string): boolean => {
  if (v === undefined) return false;
  if (typeof v === "boolean") return v;
  throw new UsageError(`In the file, "${what}" must be true or false.`);
};

/** The fields of a treasury file. Unknown names are refused so a typo cannot silently change a plan. */
export function parseCreateFile(content: string): Partial<RawCreate> {
  if (containsSecretSeed(content)) {
    throw new UsageError(
      "The file contains something that looks like a secret key. A secret key never goes in a file for this command: use the keystore (carried key import NAME).",
    );
  }
  let j: unknown;
  try {
    j = JSON.parse(content);
  } catch {
    throw new UsageError("The treasury file is not valid JSON.");
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) {
    throw new UsageError("The treasury file must hold one JSON object.");
  }
  const o = j as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!FILE_KEYS.has(k)) {
      throw new UsageError(
        `The treasury file has an unknown field "${k}". The fields are: ${[...FILE_KEYS].join(", ")}.${CLASSIC_FILE_FIELDS.has(k) ? ` "${k}" belongs to the file of carried treasury create classic; this file spells its fields like the flags of this command ("signer", not "signers").` : ""}`,
      );
    }
  }
  const tokens: RawToken[] = [];
  if (o.tokens !== undefined) {
    if (!Array.isArray(o.tokens)) throw new UsageError('In the file, "tokens" must be a list.');
    for (const t of o.tokens as unknown[]) {
      if (typeof t !== "object" || t === null || Array.isArray(t)) {
        throw new UsageError('In the file, each entry of "tokens" must be an object.');
      }
      const r = t as Record<string, unknown>;
      for (const k of Object.keys(r)) {
        if (!TOKEN_KEYS.has(k)) {
          throw new UsageError(
            `A token in the file has an unknown field "${k}". The fields are: ${[...TOKEN_KEYS].join(", ")}.`,
          );
        }
      }
      const contract = text(r.token, "token");
      const label = text(r.label, "label");
      const limit = text(r.limit, "limit");
      const period = text(r.period, "period");
      const threshold = count(r.threshold, "threshold");
      tokens.push({
        ...(contract !== undefined ? { contract } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(flag(r["no-limit"], "no-limit") ? { noLimit: true } : {}),
        ...(period !== undefined ? { period } : {}),
        ...(threshold !== undefined ? { threshold } : {}),
      });
    }
  }
  if (tokens.length > 0 && (o.token !== undefined || o.limit !== undefined)) {
    throw new UsageError(
      'In the file, give either "tokens" (a list) or the single-token fields "token", "label" and "limit", not both.',
    );
  }
  const single = {
    contract: text(o.token, "token"),
    label: text(o["token-label"], "token-label"),
    limit: text(o.limit, "limit"),
    period: text(o.period, "period"),
    noLimit: flag(o["no-limit"], "no-limit"),
  };
  const batchContract = text(o["batch-contract"], "batch-contract");
  const name = text(o.name, "name");
  const key = text(o.key, "key");
  const extendDays = count(o.days, "days");
  const governanceThreshold = count(o["governance-threshold"], "governance-threshold");
  const payoutThreshold = count(o["payout-threshold"], "payout-threshold");
  return {
    ...(name !== undefined ? { name } : {}),
    signers: list(o.signer, "signer"),
    classic: list(o["signer-classic"], "signer-classic"),
    memberKeys: list(o["member-key"], "member-key"),
    ...(governanceThreshold !== undefined ? { governanceThreshold } : {}),
    ...(payoutThreshold !== undefined ? { payoutThreshold } : {}),
    tokens:
      tokens.length > 0
        ? tokens
        : single.contract || single.label || single.limit || single.period || single.noLimit
          ? [
              {
                ...(single.contract !== undefined ? { contract: single.contract } : {}),
                ...(single.label !== undefined ? { label: single.label } : {}),
                ...(single.limit !== undefined ? { limit: single.limit } : {}),
                ...(single.period !== undefined ? { period: single.period } : {}),
                ...(single.noLimit ? { noLimit: true } : {}),
              },
            ]
          : [],
    batch: flag(o.batch, "batch"),
    ...(batchContract !== undefined ? { batchContract } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(extendDays !== undefined ? { extendDays } : {}),
    noExtend: flag(o["no-extend"], "no-extend"),
  };
}

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? (v as string[]) : undefined;

/** Merge the file (if any) and the flags into one description. A flag that is given replaces the file's value. */
export function rawCreateOf(args: Parsed): RawCreate {
  const o = args.options;
  const path = o.file as string | undefined;
  let file: Partial<RawCreate> = {};
  if (path) {
    let content: string;
    try {
      if (statSync(path).size > MAX_FILE_BYTES) {
        throw new UsageError(`The treasury file ${path} is too large for a treasury file.`);
      }
      content = readFileSync(path, "utf8");
    } catch (e) {
      if (e instanceof UsageError) throw e;
      throw new UsageError(`The treasury file ${path} could not be read.`);
    }
    file = parseCreateFile(content);
  }
  const flagToken: RawToken | undefined =
    o.token !== undefined ||
    o["token-label"] !== undefined ||
    o.limit !== undefined ||
    o["no-limit"] === true ||
    o.period !== undefined
      ? {
          ...(o.token !== undefined ? { contract: o.token as string } : {}),
          ...(o["token-label"] !== undefined ? { label: o["token-label"] as string } : {}),
          ...(o.limit !== undefined ? { limit: o.limit as string } : {}),
          ...(o["no-limit"] === true ? { noLimit: true } : {}),
          ...(o.period !== undefined ? { period: o.period as string } : {}),
        }
      : undefined;
  const fileTokens = file.tokens ?? [];
  if (flagToken && fileTokens.length > 1) {
    throw new UsageError(
      `The file lists ${fileTokens.length} tokens and a token flag (--token, --token-label, --limit, --no-limit or --period) was given as well. A flag cannot tell which of them it means: put the change in the file, or drop the flag.`,
    );
  }
  // A flag token completes the file's single token when the file has exactly one.
  const tokens: readonly RawToken[] = flagToken
    ? [fileTokens.length === 1 ? { ...(fileTokens[0] as RawToken), ...flagToken } : flagToken]
    : fileTokens;
  const key = (o.key as string | undefined) ?? file.key;
  const name = (o.name as string | undefined) ?? file.name;
  const governanceThreshold =
    (o["governance-threshold"] as number | undefined) ?? file.governanceThreshold;
  const payoutThreshold = (o["payout-threshold"] as number | undefined) ?? file.payoutThreshold;
  const batchContract = (o["batch-contract"] as string | undefined) ?? file.batchContract;
  const extendDays = (o.days as number | undefined) ?? file.extendDays;
  return {
    ...(name !== undefined ? { name } : {}),
    signers: strings(o.signer) ?? file.signers ?? [],
    classic: strings(o["signer-classic"]) ?? file.classic ?? [],
    memberKeys: strings(o["member-key"]) ?? file.memberKeys ?? [],
    ...(governanceThreshold !== undefined ? { governanceThreshold } : {}),
    ...(payoutThreshold !== undefined ? { payoutThreshold } : {}),
    tokens,
    batch: o.batch === true || file.batch === true || batchContract !== undefined,
    ...(batchContract !== undefined ? { batchContract } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(extendDays !== undefined ? { extendDays } : {}),
    noExtend: o["no-extend"] === true || file.noExtend === true,
  };
}

/** "day", "week" or a number of ledgers. */
export function parsePeriod(text: string | undefined): number {
  if (text === undefined || text === "day") return PERIOD_DAY_LEDGERS;
  if (text === "week") return PERIOD_WEEK_LEDGERS;
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 4_294_967_295) {
    throw new UsageError(
      `"${text}" is not a period. Write day, week, or a whole number of ledgers (about five seconds each).`,
    );
  }
  return Number(text);
}

/** The example every missing-input error ends with: a complete command a first-time user can adapt. */
export const CREATE_EXAMPLE =
  "carried treasury create smart --name grants --signer alice --signer bob --signer carol --signer backup --limit 1000 --key deployer";

/** What is missing from the description, in plain words; empty when it is complete. */
export function missingInputs(raw: RawCreate, keyStdin = false): string[] {
  const missing: string[] = [];
  if (raw.signers.length + raw.classic.length === 0) {
    missing.push(
      "at least one signer: --signer NAME (a key from carried key list; make one with carried key new NAME), --signer ed25519:G..., or --signer-classic G...",
    );
  }
  if (!raw.key && !keyStdin) {
    missing.push(
      "--key NAME: the funded key that pays every fee and rent (it need not be a signer)",
    );
  }
  const tokens: readonly RawToken[] = raw.tokens.length > 0 ? raw.tokens : [{}];
  if (tokens.some((t) => !t.noLimit && t.limit === undefined)) {
    missing.push(
      `--limit AMOUNT${tokens.length > 1 ? " (for each token)" : ""}: the most the payout rule lets out per period, in whole units (or --no-limit to have none, which the plan warns about)`,
    );
  }
  return missing;
}
