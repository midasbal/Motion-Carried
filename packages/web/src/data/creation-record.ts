import { type CreatePlan, plain } from "@motion-carried/core";
import type { ListStore } from "./passkey.js";

/**
 * What this browser keeps about a treasury it began to create, so that after a reload or a closed
 * tab the app can still say what happened and where the account is. Public data only: the account
 * address, the plan's code, the name, the signer lines, the mode and the last step reached. It never
 * holds a key: the paying key lives in memory and is gone with the page.
 */
export interface CreationRecord {
  readonly network: string;
  /** The plan's short code, which names one creation in this browser. */
  readonly token: string;
  readonly name: string;
  readonly mode: "full" | "handover";
  /** Passkey lines and delegated addresses, as typed: all public. */
  readonly signers: readonly string[];
  /**
   * The rest of what the person filled in, all public: with the name and the signer lines it is the
   * whole plan, so an unfinished creation can be finished later from what the chain shows. Absent
   * in a record kept by an older version, which can then only be looked at.
   */
  readonly form?: CreationForm;
  /** Set once the account exists. */
  readonly account?: string;
  /** The last step that landed, in words; empty before the first one. */
  readonly step: string;
  /** How far it got: started (nothing on chain yet), created (the account exists), finished (rule 0 removed), stopped (an error ended it). */
  readonly stage: "started" | "created" | "finished" | "stopped";
  readonly startedAt: number;
  readonly updatedAt: number;
}

/** The payout and approval choices of a creation form, as typed. */
export interface CreationForm {
  readonly limit: string;
  readonly noLimit: boolean;
  readonly period: "day" | "week";
  readonly governance: string;
  readonly payout: string;
  /** The second token as typed (a contract address or CODE:ISSUER), its limit and whether it has none; absent in an older record. */
  readonly token?: string;
  readonly tokenLimit?: string;
  readonly tokenNoLimit?: boolean;
}

export const CREATIONS_KEY = "motion-carried.creations";

/** Most records kept: the newest ones. */
const KEEP = 20;

function all(store: ListStore): CreationRecord[] {
  let rows: unknown;
  try {
    rows = JSON.parse(store.getItem(CREATIONS_KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r: Partial<CreationRecord> | null) => {
    if (
      !r ||
      typeof r.network !== "string" ||
      typeof r.token !== "string" ||
      typeof r.step !== "string" ||
      typeof r.startedAt !== "number" ||
      typeof r.updatedAt !== "number" ||
      !Array.isArray(r.signers) ||
      (r.mode !== "full" && r.mode !== "handover") ||
      (r.stage !== "started" &&
        r.stage !== "created" &&
        r.stage !== "finished" &&
        r.stage !== "stopped")
    ) {
      return [];
    }
    return [r as CreationRecord];
  });
}

function save(store: ListStore, rows: readonly CreationRecord[]): boolean {
  try {
    store.setItem(CREATIONS_KEY, JSON.stringify(rows.slice(-KEEP)));
    return true;
  } catch {
    // Storage is a convenience: the creation goes on, and the page says the record was not kept.
    return false;
  }
}

/** The records kept in this browser for a network, oldest first. */
export const creationsOf = (store: ListStore, network: string): CreationRecord[] =>
  all(store).filter((r) => r.network === network);

/** The record whose account is this one, if this browser made it. */
export const creationOfAccount = (
  store: ListStore,
  network: string,
  account: string,
): CreationRecord | undefined => creationsOf(store, network).find((r) => r.account === account);

/**
 * The newest creation this browser began and did not finish whose account exists (created without
 * setup rule 0 removed, or stopped after that), if any: something there is to continue. A record of
 * a creation that never made an account has nothing to continue.
 */
export const unfinishedCreation = (
  store: ListStore | undefined,
  network: string,
): CreationRecord | undefined =>
  store === undefined
    ? undefined
    : creationsOf(store, network)
        .filter((r) => r.stage !== "finished" && r.account !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];

/** Begin a record for a plan about to run. Returns whether it was kept. */
export function startCreation(
  store: ListStore,
  plan: CreatePlan,
  signerLines: readonly string[],
  now: number,
  form?: CreationForm,
): boolean {
  const rest = all(store).filter(
    (r) => !(r.network === plan.input.network && r.token === plan.token),
  );
  const record: CreationRecord = {
    network: plan.input.network,
    token: plan.token,
    name: plain(plan.input.name ?? ""),
    mode: plan.mode === "full" ? "full" : "handover",
    signers: signerLines.map((l) => plain(l)),
    ...(form ? { form } : {}),
    step: "",
    stage: "started",
    startedAt: now,
    updatedAt: now,
  };
  return save(store, [...rest, record]);
}

/** Change the record of a plan: a step landed, the account appeared, or the run ended. */
export function noteCreation(
  store: ListStore,
  plan: CreatePlan,
  change: Partial<Pick<CreationRecord, "account" | "step" | "stage">>,
  now: number,
): boolean {
  return noteCreationOf(store, plan.input.network, plan.token, change, now);
}

/** The same, for a record named by its network and code (a creation being finished has a new plan code). */
export function noteCreationOf(
  store: ListStore,
  network: string,
  token: string,
  change: Partial<Pick<CreationRecord, "account" | "step" | "stage">>,
  now: number,
): boolean {
  const rows = all(store);
  const i = rows.findIndex((r) => r.network === network && r.token === token);
  const current = rows[i];
  if (!current) return false;
  rows[i] = { ...current, ...change, updatedAt: now };
  return save(store, rows);
}

/** One line for a person: what happened to a creation this browser began. */
export function creationLine(r: CreationRecord): string {
  const who = r.name === "" ? "A treasury" : `The treasury "${r.name}"`;
  const where = r.account === undefined ? "" : ` (${r.account})`;
  switch (r.stage) {
    case "finished":
      return `${who}${where} was created from this browser and finished: setup rule 0 was removed.`;
    case "created":
      return `${who}${where} was created from this browser but not finished${r.step === "" ? "" : `; the last step reached was: ${r.step}`}. Do not fund it until setup rule 0 is removed.`;
    case "stopped":
      return `${who}${where} stopped${r.step === "" ? " before the first step" : ` after: ${r.step}`}.${r.account === undefined ? " No account was made." : " Do not fund it until setup rule 0 is removed."}`;
    default:
      return `${who} was started from this browser; ${r.account === undefined ? "no account was made yet" : "the account exists"}${r.step === "" ? "" : `; the last step reached was: ${r.step}`}.`;
  }
}

/** The browser's local storage as the record uses it, or none where the browser refuses it. */
export function browserListStore(): ListStore | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}
