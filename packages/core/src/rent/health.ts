import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { type Finding, type LintContext, lintRules } from "../accounts/linter.js";
import { type PinProblem, type PinTarget, pinProblem, readWasmHashes } from "../accounts/pins.js";
import { BATCH_WASM_HASHES, pinnedContract } from "../accounts/registry.js";
import type { RuleView } from "../accounts/rules.js";
import type { NetworkConfig } from "../network.js";
import { isStandingOrderWasm } from "../orders/pin.js";
import {
  type DependencyList,
  type InstanceInfo,
  listDependencies,
  type TokenCheck,
} from "./dependencies.js";
import { type ExtendPlan, horizonLedgers, planExtend } from "./extend.js";
import { readTransactionLimits } from "./limits.js";
import { planRestore, type RestorePlan } from "./restore.js";
import { type ArchivalSettings, readArchivalSettings, readEntries } from "./ttl.js";
import { DEFAULT_HORIZON_DAYS, type EntryHealth, EXPIRING_SOON_DAYS } from "./types.js";

export type VerdictKind = "healthy" | "incomplete" | "needs-extending" | "archived" | "missing";

export interface Verdict {
  readonly kind: VerdictKind;
  /** One plain line. */
  readonly line: string;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The calendar day (UTC) a ledger closes, estimated from the time the network is read at. */
export function dateOfLedger(
  ledger: number,
  now: { readonly ledger: number; readonly ms: number; readonly ledgerSeconds: number },
): string {
  const ms = now.ms + (ledger - now.ledger) * now.ledgerSeconds * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

export interface VerdictContext {
  readonly ledger: number;
  readonly ms: number;
  readonly ledgerSeconds: number;
  /** What to restore: the argument of the restore command, a treasury or a contract. */
  readonly target: string;
  /** The tokens whose balance entry was looked for, in words. Named in a healthy verdict, so it cannot read as more than the list. */
  readonly tokens?: readonly string[];
  /** What could not be read: any of it makes a clean bill of health "incomplete". */
  readonly unchecked?: readonly string[];
}

/** What is archived, in words: the first three entries by name, then how many more. */
function namesOf(entries: readonly EntryHealth[]): string {
  const shown = entries.slice(0, 3).map((e) => e.label);
  const more = entries.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

/**
 * The first line of a health screen. Archived outranks missing outranks expiring outranks healthy:
 * the worst thing the treasury depends on decides it. A healthy line says which entries and which
 * tokens it covers; when something could not be read, a clean list is "incomplete", never healthy.
 */
export function verdictOf(entries: readonly EntryHealth[], ctx: VerdictContext): Verdict {
  const unchecked = ctx.unchecked ?? [];
  const incomplete = unchecked.length > 0 ? "; the list is incomplete, see the notes" : "";
  const archived = entries.filter((e) => e.state === "archived");
  if (archived.length > 0) {
    return {
      kind: "archived",
      line: `archived and needs restoring: ${plural(archived.length, "entry", "entries")}, ${namesOf(archived)} (carried restore ${ctx.target} --key NAME)${incomplete}`,
    };
  }
  const missing = entries.filter((e) => e.state === "missing");
  if (missing.length > 0) {
    return {
      kind: "missing",
      line: `not found: ${plural(missing.length, "entry does", "entries do")} not exist on the network, neither live nor archived, so there is nothing to extend or restore${incomplete}`,
    };
  }
  const ends = (list: readonly EntryHealth[]): string =>
    dateOfLedger(Math.min(...list.map((e) => e.liveUntil ?? Number.POSITIVE_INFINITY)), ctx);
  const soon = entries.filter((e) => e.state === "expiring");
  if (soon.length > 0) {
    return {
      kind: "needs-extending",
      line: `needs extending by ${ends(soon)}: ${plural(soon.length, "entry has", "entries have")} under ${EXPIRING_SOON_DAYS} days left${incomplete}`,
    };
  }
  const least = Math.min(...entries.map((e) => e.daysLeft ?? Number.POSITIVE_INFINITY));
  const covered = `${plural(entries.length, "entry listed has", "entries listed have")} at least ${Math.floor(least)} days left (earliest ends ${ends(entries)})`;
  const tokens = ctx.tokens ?? [];
  if (unchecked.length > 0) {
    return {
      kind: "incomplete",
      line: `incomplete: the ${covered}, but ${plural(unchecked.length, "part could", "parts could")} not be read (see the notes)`,
    };
  }
  return {
    kind: "healthy",
    line: `healthy for the ${plural(entries.length, "entry", "entries")} listed: ${entries.length === 1 ? "it has" : "every one has"} at least ${Math.floor(least)} days left (earliest ends ${ends(entries)})${tokens.length > 0 ? `. Balance entries checked in: ${tokens.join(", ")}; the treasury's balance in any other token was not checked` : ""}`,
  };
}

/** The finding codes that are about a rule's end. */
const EXPIRY_CODES = new Set([
  "rule-expired",
  "governance-ended",
  "governance-expiry-soon",
  "governance-expires",
]);

/** The linter's findings about rules that have ended or end soon, for a rule set read at `ledger`. */
export function ruleExpiries(rules: readonly RuleView[], ctx: LintContext): Finding[] {
  return lintRules(rules, ctx).filter((f) => EXPIRY_CODES.has(f.code));
}

/** One contract's code against the pin. */
export interface PinResult {
  readonly address: string;
  readonly label: string;
  readonly role: PinTarget["role"];
  readonly ok: boolean;
  readonly message: string;
}

/** Which contracts are checked against a pin, and as what. A token is not pinned: only its existence matters. */
export function pinTargets(
  subject: string,
  smart: boolean,
  rules: readonly RuleView[],
  instances: ReadonlyMap<string, InstanceInfo>,
): { target: PinTarget; label: string }[] {
  if (!smart) return [];
  const out: { target: PinTarget; label: string }[] = [
    { target: { address: subject, role: "account" }, label: "treasury account" },
  ];
  const seen = new Set<string>([subject]);
  const add = (address: string, role: PinTarget["role"], label: string): void => {
    if (seen.has(address)) return;
    seen.add(address);
    out.push({ target: { address, role }, label });
  };
  for (const r of rules) {
    for (const p of r.policies) {
      // A standing order policy is known by the code it runs, at whatever address it was deployed.
      const hash = instances.get(p.address)?.wasmHash;
      const byCode =
        p.kind === "standing-order" || (hash !== undefined && isStandingOrderWasm(hash));
      add(
        p.address,
        "policy",
        byCode ? "standing order policy" : (pinnedContract(p.address)?.name ?? "policy contract"),
      );
    }
    for (const s of r.signers)
      if (s.kind === "external")
        add(s.verifier, "verifier", pinnedContract(s.verifier)?.name ?? "signature verifier");
    if (r.scope.kind === "call") {
      const hash = instances.get(r.scope.contract)?.wasmHash;
      if (hash !== undefined && BATCH_WASM_HASHES.includes(hash)) {
        add(r.scope.contract, "batch", "batch payout contract");
      }
    }
  }
  return out;
}

/** The result for each target, from the wasm hashes the chain reports. */
export function pinResults(
  targets: readonly { target: PinTarget; label: string }[],
  hashes: Readonly<Record<string, string>>,
): PinResult[] {
  return targets.map(({ target, label }) => {
    const problem: PinProblem | undefined = pinProblem(target, hashes);
    return {
      address: target.address,
      label,
      role: target.role,
      ok: problem === undefined,
      message: problem?.message ?? `The ${label} runs the code this product has reviewed.`,
    };
  });
}

/** What one kind of plan costs, or why it could not be priced. */
export interface PriceBlock<P> {
  readonly plan?: P;
  readonly error?: string;
}

export interface ContractHealth {
  readonly kind: "contract";
  readonly network: string;
  readonly subject: string;
  readonly smart: boolean;
  readonly ledger: number;
  readonly horizonDays: number;
  readonly entries: readonly EntryHealth[];
  readonly verdict: Verdict;
  readonly extend: PriceBlock<ExtendPlan>;
  readonly restore: PriceBlock<RestorePlan>;
  readonly ruleExpiries: readonly Finding[];
  readonly pins: readonly PinResult[];
  /** The tokens the treasury's balance entry was looked for in. */
  readonly tokens: readonly TokenCheck[];
  readonly notes: readonly string[];
  readonly settings: ArchivalSettings;
  /** Seconds a ledger takes on this network, for the dates the screen prints. */
  readonly ledgerSeconds: number;
  /** When the screen was read, ms since the epoch, for the dates it prints. */
  readonly readAt: number;
}

export interface HealthOptions {
  readonly days?: number;
  /** Token contracts to check the treasury's balance entry in, besides the ones listed by default (see `ListOptions`). */
  readonly tokens?: readonly string[];
  /** For tests: the clock. */
  readonly now?: () => number;
  readonly list?: DependencyList;
  /** The treasury's rules, when the caller has just read them: they are not read again. */
  readonly rules?: readonly RuleView[];
}

/**
 * Read a contract or treasury and say how long every entry it depends on will live, what extending
 * and restoring would cost (from simulation, nothing sent), which rules end, and whether the
 * contracts are still the pinned code.
 */
export async function contractHealth(
  server: rpc.Server,
  network: NetworkConfig,
  subject: string,
  options: HealthOptions = {},
): Promise<ContractHealth> {
  const days = options.days ?? DEFAULT_HORIZON_DAYS;
  // The archival settings, the network's transaction limits and the list of entries do not depend on each other.
  const limits = readTransactionLimits(server).catch(() => undefined);
  const [settings, list] = await Promise.all([
    readArchivalSettings(server),
    options.list ??
      listDependencies(server, network, subject, {
        ...(options.tokens ? { tokens: options.tokens } : {}),
        ...(options.rules ? { rules: options.rules } : {}),
      }),
  ]);
  horizonLedgers(days, settings);
  const reading = await readEntries(server, network, list.dependencies);
  const readAt = (options.now ?? Date.now)();
  const entries = reading.entries;

  // The two prices and the code hashes all start from the entries just read.
  const instances = list.instances;
  const hashRead = readWasmHashes(server, [list.subject, ...instances.keys()]);
  const [extend, restore, hashes] = await Promise.all([
    planExtend(server, network, entries, days, settings, { perEntry: true, limits }).then(
      (plan): PriceBlock<ExtendPlan> => ({ plan }),
      (e: unknown): PriceBlock<ExtendPlan> => ({
        error: e instanceof Error ? e.message : String(e),
      }),
    ),
    planRestore(server, network, entries).then(
      (plan): PriceBlock<RestorePlan> => ({ plan }),
      (e: unknown): PriceBlock<RestorePlan> => ({
        error: e instanceof Error ? e.message : String(e),
      }),
    ),
    hashRead,
  ]);
  const pins = pinResults(pinTargets(subject, list.smart, list.rules, instances), hashes);
  const batchContracts = [...instances]
    .filter(([, i]) => i.wasmHash !== undefined && BATCH_WASM_HASHES.includes(i.wasmHash))
    .map(([a]) => a);
  const expiries = list.smart
    ? ruleExpiries(list.rules, { account: subject, batchContracts, ledger: reading.ledger })
    : [];

  return {
    kind: "contract",
    network: network.name,
    subject,
    smart: list.smart,
    ledger: reading.ledger,
    horizonDays: days,
    entries,
    verdict: verdictOf(entries, {
      ledger: reading.ledger,
      ms: readAt,
      ledgerSeconds: network.ledgerSeconds,
      target: subject,
      tokens: list.tokens
        .filter((t) => t.held !== undefined)
        .map((t) => (t.held ? t.label : `${t.label} (none held)`)),
      unchecked: list.unchecked,
    }),
    extend,
    restore,
    ruleExpiries: expiries,
    pins,
    tokens: list.tokens,
    notes: list.notes,
    settings,
    ledgerSeconds: network.ledgerSeconds,
    readAt,
  };
}

// ---------------------------------------------------------------------------------- classic

/** An account whose spendable balance is under this (1 XLM, in stroops) is called low. */
export const LOW_SPENDABLE_STROOPS = 10_000_000n;

export interface ClassicHealth {
  readonly kind: "classic";
  readonly network: string;
  readonly account: string;
  /** What one reserve unit is, stroops. */
  readonly baseReserve: bigint;
  readonly subentries: {
    readonly total: number;
    readonly signers: number;
    readonly trustlines: number;
    readonly data: number;
    /** What is left after the others: offers and anything else Horizon does not list apart. */
    readonly offersAndOther: number;
  };
  readonly sponsoring: number;
  readonly sponsored: number;
  readonly balance: bigint;
  readonly sellingLiabilities: bigint;
  readonly minimumBalance: bigint;
  readonly spendable: bigint;
  readonly verdict: Verdict;
}

const toStroops = (text: string): bigint => BigInt(text.replace(".", ""));

interface HorizonAccount {
  readonly balances: readonly {
    readonly asset_type: string;
    readonly balance: string;
    readonly selling_liabilities?: string;
  }[];
  readonly subentry_count: number;
  readonly num_sponsoring?: number;
  readonly num_sponsored?: number;
  readonly signers: readonly { readonly key: string; readonly type: string }[];
  readonly data_attr?: Readonly<Record<string, string>>;
}

/**
 * A classic account has no rent. What it has is a reserve: a minimum balance that grows with every
 * signer, trust line, offer and data entry it holds. Read from Horizon.
 */
export async function classicHealth(
  horizon: Horizon.Server,
  network: NetworkConfig,
  account: string,
): Promise<ClassicHealth> {
  const a = (await horizon.loadAccount(account)) as unknown as HorizonAccount;
  const ledgers = await horizon.ledgers().order("desc").limit(1).call();
  const reserve = (ledgers.records[0] as unknown as { base_reserve_in_stroops?: number | string })
    ?.base_reserve_in_stroops;
  if (reserve === undefined) throw new Error("The network did not report its base reserve.");
  return classicHealthOf(account, network.name, a, BigInt(reserve));
}

/** The arithmetic of the reserve, from an account record and the base reserve. */
export function classicHealthOf(
  account: string,
  network: string,
  a: HorizonAccount,
  baseReserve: bigint,
): ClassicHealth {
  const native = a.balances.find((b) => b.asset_type === "native");
  const balance = native ? toStroops(native.balance) : 0n;
  const selling = native?.selling_liabilities ? toStroops(native.selling_liabilities) : 0n;
  const sponsoring = a.num_sponsoring ?? 0;
  const sponsored = a.num_sponsored ?? 0;
  const signers = a.signers.filter((s) => s.key !== account).length;
  const trustlines = a.balances.filter((b) => b.asset_type !== "native").length;
  const data = Object.keys(a.data_attr ?? {}).length;
  const minimum = BigInt(2 + a.subentry_count + sponsoring - sponsored) * baseReserve;
  const spendable = balance - minimum - selling;
  const verdict: Verdict =
    spendable < 0n
      ? {
          kind: "missing",
          line: "below its reserve: the balance is under the account's minimum, so it cannot pay or change anything until it is topped up",
        }
      : spendable < LOW_SPENDABLE_STROOPS
        ? {
            kind: "needs-extending",
            line: `low balance: only ${stroopsText(spendable)} above its reserve is spendable (a classic account has no rent, but it needs some lumens to pay fees)`,
          }
        : {
            kind: "healthy",
            line: "healthy: a classic account has no rent, and its balance is above its reserve",
          };
  return {
    kind: "classic",
    network,
    account,
    baseReserve,
    subentries: {
      total: a.subentry_count,
      signers,
      trustlines,
      data,
      offersAndOther: Math.max(0, a.subentry_count - signers - trustlines - data),
    },
    sponsoring,
    sponsored,
    balance,
    sellingLiabilities: selling,
    minimumBalance: minimum,
    spendable,
    verdict,
  };
}

/** Stroops as lumens, "12.5 XLM". */
export function stroopsText(stroops: bigint): string {
  const negative = stroops < 0n;
  const digits = (negative ? -stroops : stroops).toString().padStart(8, "0");
  const fraction = digits.slice(-7).replace(/0+$/, "");
  return `${negative ? "-" : ""}${digits.slice(0, -7)}${fraction ? `.${fraction}` : ""} XLM`;
}
