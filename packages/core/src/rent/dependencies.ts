import { Address, Asset, type rpc, xdr } from "@stellar/stellar-sdk";
import { BATCH_WASM_HASHES, lookupWasm, pinnedContract } from "../accounts/registry.js";
import { type PolicyDirectory, type RuleView, readAccountRules } from "../accounts/rules.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { toHex } from "../bytes.js";
import { ContractReadError, simulateRead } from "../chain.js";
import { mapLimit } from "../concurrency.js";
import { short } from "../format.js";
import type { NetworkConfig } from "../network.js";
import { orderLedgerKey } from "../orders/keys.js";
import { address as addressVal, u32 } from "../scval.js";
import {
  ArchivedEntryError,
  describeLedgerKey,
  labelOfContract,
  NATIVE_ASSET_LABEL,
  storageHint,
} from "./archived.js";
import { codeKey, instanceKey, isRentKey, readLiveUntil, SIMULATION_SOURCE } from "./ttl.js";
import type { Dependency, EntryRole } from "./types.js";

/** What a contract's instance entry says it runs. */
export interface InstanceInfo {
  /** `wasm`: its own code entry. `stellar-asset`: built in, no code entry. `unreadable`: the instance is not live. */
  readonly kind: "wasm" | "stellar-asset" | "unreadable";
  /** Hex wasm hash, for `wasm`. */
  readonly wasmHash?: string;
}

/** Instances of the contracts, read in one request. A contract that is not live is `unreadable`. */
export async function readInstances(
  server: rpc.Server,
  addresses: readonly string[],
): Promise<Map<string, InstanceInfo>> {
  const out = new Map<string, InstanceInfo>();
  const unique = [...new Set(addresses)];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const res = await server.getLedgerEntries(...chunk.map(instanceKey));
    for (const e of res.entries) {
      const data = e.val.type === "contractData" ? e.val.contractData : undefined;
      if (data?.val.type !== "scvContractInstance") continue;
      const who = Address.fromScAddress(data.contract).toString();
      const exec = data.val.instance.executable;
      out.set(
        who,
        exec.type === "contractExecutableWasm"
          ? { kind: "wasm", wasmHash: toHex(exec.wasmHash.value) }
          : { kind: "stellar-asset" },
      );
    }
  }
  for (const a of unique) if (!out.has(a)) out.set(a, { kind: "unreadable" });
  return out;
}

/** The contracts a rule set names besides the account: policies, signature verifiers and the contracts its rules cover. */
export function contractsOfRules(
  rules: readonly RuleView[],
  account: string,
): { policies: string[]; verifiers: string[]; scoped: string[] } {
  const policies = new Set<string>();
  const verifiers = new Set<string>();
  const scoped = new Set<string>();
  for (const r of rules) {
    for (const p of r.policies) policies.add(p.address);
    for (const s of r.signers) if (s.kind === "external") verifiers.add(s.verifier);
    if (r.scope.kind === "call" && r.scope.contract !== account) scoped.add(r.scope.contract);
  }
  return { policies: [...policies], verifiers: [...verifiers], scoped: [...scoped] };
}

export interface DependencyInput {
  /** The contract asked about. */
  readonly subject: string;
  /** True when it was read as a smart account (it answered the account's own functions). */
  readonly smart: boolean;
  readonly rules: readonly RuleView[];
  readonly instances: ReadonlyMap<string, InstanceInfo>;
  /** Token contracts the treasury is checked for, besides the ones its rules cover. */
  readonly tokens?: readonly string[];
  /** Keys a read of the account, its policies and its token balances touches, from simulation footprints. Anything without rent is ignored. */
  readonly footprint: readonly xdr.LedgerKey[];
}

/** A token contract's name in a list: the native asset by name, any other by its address. */
export const tokenLabel = (contract: string): string =>
  labelOfContract(contract) === NATIVE_ASSET_LABEL
    ? NATIVE_ASSET_LABEL
    : `token contract ${short(contract)}`;

/**
 * Every entry whose archival would stop the treasury: the contract's instance and code; each policy
 * and signature verifier its rules use (instance and code); each contract a rule covers (the batch
 * contract with its code, a token with its instance, and its code when it has one); each token the
 * treasury is checked for (its instance and code, and the treasury's own balance entry in it); and
 * the stored data a read of them touches. No duplicates. Pure: the reading is done by `listDependencies`.
 */
export function buildDependencies(input: DependencyInput): Dependency[] {
  const { subject, smart, rules, instances } = input;
  const roles = new Map<string, EntryRole>();
  const labels = new Map<string, string>();
  const name = (address: string): string => labelOfContract(address, (a) => labels.get(a));
  const set = (address: string, role: EntryRole, label: string): void => {
    if (!roles.has(address)) {
      roles.set(address, role);
      labels.set(address, label);
    }
  };
  set(
    subject,
    "account",
    smart
      ? "treasury account"
      : instances.get(subject)?.kind === "stellar-asset"
        ? "Stellar asset contract"
        : labelOfContract(subject),
  );
  const named = contractsOfRules(rules, subject);
  const orderPolicies = new Set(
    rules.flatMap((r) =>
      r.policies.filter((p) => p.kind === "standing-order").map((p) => p.address),
    ),
  );
  for (const p of named.policies) {
    set(
      p,
      "policy",
      orderPolicies.has(p)
        ? "standing order policy"
        : (pinnedContract(p)?.name ?? "policy contract"),
    );
  }
  for (const v of named.verifiers)
    set(v, "verifier", pinnedContract(v)?.name ?? "signature verifier");
  for (const c of named.scoped) {
    const hash = instances.get(c)?.wasmHash;
    if (hash !== undefined && BATCH_WASM_HASHES.includes(hash)) {
      set(c, "batch", "batch payout contract");
    } else {
      set(
        c,
        "token",
        labelOfContract(c) === NATIVE_ASSET_LABEL ? NATIVE_ASSET_LABEL : "token contract",
      );
    }
  }
  if (smart) {
    for (const c of input.tokens ?? []) {
      set(
        c,
        "token",
        labelOfContract(c) === NATIVE_ASSET_LABEL ? NATIVE_ASSET_LABEL : "token contract",
      );
    }
  }

  const out = new Map<string, Dependency>();
  const add = (d: Dependency): void => {
    if (!out.has(d.keyXdr)) out.set(d.keyXdr, d);
  };
  for (const [address, role] of roles) {
    const label = labels.get(address) ?? name(address);
    const key = instanceKey(address);
    add({ label, role, kind: "contract-instance", address, keyXdr: key.toXDR("base64") });
    const info = instances.get(address);
    // A contract whose instance cannot be read has an unknown code, unless it is one this product pins.
    const hash = info?.wasmHash ?? pinnedContract(address)?.wasmHash;
    if (info?.kind !== "stellar-asset" && hash !== undefined) {
      add({
        label: `${label} code`,
        role,
        kind: "contract-code",
        codeHash: hash,
        keyXdr: codeKey(hash).toXDR("base64"),
      });
    }
  }
  // A standing order lives in one entry of its policy, keyed by the account and the rule. Its
  // archival ends the order's payments, so it is kept alive with the rest, whether or not a read
  // happened to touch it.
  for (const rule of rules) {
    for (const p of rule.policies) {
      if (p.kind !== "standing-order") continue;
      add({
        label: `standing order of rule ${rule.id} (stored by the standing order policy)`,
        role: "storage",
        kind: "contract-data",
        address: p.address,
        keyXdr: orderLedgerKey(p.address, subject, rule.id).toXDR("base64"),
      });
    }
  }
  for (const key of input.footprint) {
    if (!isRentKey(key)) continue;
    const ref = describeLedgerKey(key, (a) => labels.get(a));
    if (out.has(ref.keyXdr)) continue;
    const owner = ref.address === undefined ? undefined : roles.get(ref.address);
    if (owner === "token" && ref.kind === "contract-data") {
      // What a token's balance read touches is the treasury's own holding of it.
      const hint = key.type === "contractData" ? storageHint(key.contractData.key) : "";
      add({
        ...ref,
        role: "balance",
        ...(hint.startsWith("Balance")
          ? {
              label: `${labels.get(ref.address ?? "") ?? "token contract"} balance of the treasury`,
            }
          : {}),
      });
      continue;
    }
    add({
      ...ref,
      role: ref.kind === "contract-data" ? "storage" : (owner ?? "storage"),
    });
  }
  return [...out.values()];
}

/** The keys a read of a contract function touches, from a simulation. A read the network refuses raises `ContractReadError`. */
async function footprintOf(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  contract: string,
  fn: string,
  args: readonly xdr.ScVal[],
): Promise<xdr.LedgerKey[]> {
  const sim = await simulateRead(server, network, source, contract, fn, args);
  return [...sim.transactionData.getReadOnly(), ...sim.transactionData.getReadWrite()];
}

/** The read that shows what a policy stores for a rule, by the kind of policy. */
function policyProbe(
  p: RuleView["policies"][number],
  ruleId: number,
  account: string,
): { fn: string; args: xdr.ScVal[] } | undefined {
  if (p.kind === "threshold" || p.kind === "weighted-threshold") {
    return { fn: "get_threshold", args: [u32(ruleId), addressVal(account)] };
  }
  if (p.kind === "spending-limit") {
    return { fn: "get_spending_limit_data", args: [u32(ruleId), addressVal(account)] };
  }
  return undefined;
}

/** One token the treasury was checked for, and whether it holds any. */
export interface TokenCheck {
  readonly contract: string;
  readonly label: string;
  /**
   * True when the treasury has a balance entry in it, false when it holds none (then there is nothing
   * of it to keep alive), undefined when the balance could not be read.
   */
  readonly held?: boolean;
}

export interface DependencyList {
  readonly subject: string;
  readonly smart: boolean;
  readonly rules: readonly RuleView[];
  /** What each contract named (the subject, policies, verifiers, covered contracts and tokens) runs. */
  readonly instances: ReadonlyMap<string, InstanceInfo>;
  readonly dependencies: readonly Dependency[];
  /** Every token whose balance entry was looked for: the native asset, the tokens the rules cover, and any named by the caller. */
  readonly tokens: readonly TokenCheck[];
  /** Plain sentences about what the list leaves out or why it is short. */
  readonly notes: readonly string[];
  /** What could not be read, so the list is known to be incomplete (a subset of the notes). */
  readonly unchecked: readonly string[];
  /** Set when reading the rules stopped on an archived entry: the list then holds what was known. */
  readonly archived?: ArchivedEntryError;
}

export interface ListOptions {
  /** Which policy contracts are which kind (default: the testnet ones). */
  readonly directory?: PolicyDirectory;
  /** The address simulations are made from. It does not have to exist (default: an address that exists nowhere). */
  readonly source?: string;
  /**
   * Token contracts to check the treasury's balance entry in, besides the network's native asset and
   * the tokens its rules cover. A smart treasury's tokens are not listed on the chain, so the caller
   * names the ones it knows.
   */
  readonly tokens?: readonly string[];
  /** The treasury's rules, when the caller has just read them: they are not read again. */
  readonly rules?: readonly RuleView[];
}

/** How many simulations are in flight at once. The public RPC refuses a burst. */
const SIMULATIONS_AT_ONCE = 16;

/** A balance entry: persistent data of the token itself, not its instance. */
const isBalanceKey = (key: xdr.LedgerKey, token: string): boolean =>
  isRentKey(key) &&
  key.type === "contractData" &&
  key.contractData.key.type !== "scvLedgerKeyContractInstance" &&
  Address.fromScAddress(key.contractData.contract).toString() === token;

interface Probe {
  /** Said in a note when it fails. */
  readonly what: string;
  /** The token this probe reads the balance in, for a balance read. */
  readonly token?: string;
  readonly read: () => Promise<xdr.LedgerKey[]>;
}

type ProbeResult =
  | { readonly probe: Probe; readonly keys: xdr.LedgerKey[] }
  | { readonly probe: Probe; readonly archived: ArchivedEntryError }
  | { readonly probe: Probe; readonly failure: string };

/** Run the probes a few at a time. A refused read is a note; an archived entry is kept; any other failure is raised. */
async function runProbes(probes: readonly Probe[]): Promise<ProbeResult[]> {
  return mapLimit(probes, SIMULATIONS_AT_ONCE, async (probe): Promise<ProbeResult> => {
    try {
      return { probe, keys: await probe.read() };
    } catch (e) {
      if (e instanceof ArchivedEntryError) return { probe, archived: e };
      if (e instanceof ContractReadError) return { probe, failure: e.message };
      throw e;
    }
  });
}

/**
 * Read a contract and list every entry it depends on (see `buildDependencies`). A contract that is
 * not a smart account is listed by its own instance and code. A treasury whose own entries are
 * archived cannot be read: the archived entries the network names are listed and the note says so.
 * Whatever could not be read is named in the notes and in `unchecked`, so a short list is never
 * mistaken for a complete one.
 */
export async function listDependencies(
  server: rpc.Server,
  network: NetworkConfig,
  subject: string,
  options: ListOptions = {},
): Promise<DependencyList> {
  new Address(subject);
  const directory = options.directory ?? TESTNET_POLICIES;
  const source = options.source ?? SIMULATION_SOURCE;
  const notes: string[] = [];
  const unchecked: string[] = [];
  // Rules the caller has just read say the contract is a smart account, so its instance is read with
  // the others in one request instead of first.
  const given = options.rules !== undefined;
  const own: InstanceInfo = given
    ? { kind: "unreadable" }
    : ((await readInstances(server, [subject])).get(subject) ?? { kind: "unreadable" });

  // Whether the contract is a smart account is decided by what it is, never by how a read failed:
  // a Stellar Asset Contract is not one; a contract with this product's account code is, and a read
  // that fails then is an error; any other code is tried, and only the host's "no such function"
  // (or a contract that is not live) means it is not an account.
  const knownAccount = own.wasmHash !== undefined && lookupWasm(own.wasmHash) !== undefined;
  let rules: RuleView[] = [];
  let smart = false;
  let archived: ArchivedEntryError | undefined;
  if (own.kind === "stellar-asset") {
    notes.push(
      "This is a Stellar Asset Contract, not a smart account, so it is listed by its own instance only.",
    );
  } else {
    try {
      rules = options.rules
        ? [...options.rules]
        : await readAccountRules(server, network, directory, subject, source);
      smart = true;
    } catch (e) {
      if (e instanceof ArchivedEntryError) {
        archived = e;
        unchecked.push("The rules could not be read because entries are archived.");
        notes.push(
          "The rules could not be read because entries are archived: the list holds what is known and is completed after they are restored.",
        );
      } else if (
        e instanceof ContractReadError &&
        !knownAccount &&
        (own.kind === "unreadable" || e.missingFunction)
      ) {
        notes.push(
          "This contract does not answer as a smart account, so it is listed by its own instance and code only.",
        );
      } else {
        throw e;
      }
    }
  }

  const named = contractsOfRules(rules, subject);
  const nativeAsset = Asset.native().contractId(network.passphrase);
  const others = new Set([
    ...named.policies,
    ...named.verifiers,
    ...named.scoped,
    ...(smart ? [nativeAsset, ...(options.tokens ?? [])] : []),
  ]);
  const readOthers = await readInstances(server, given ? [subject, ...others] : [...others]);
  const instances = given ? new Map(readOthers) : new Map([[subject, own], ...readOthers]);
  const isBatch = (c: string): boolean => {
    const hash = instances.get(c)?.wasmHash;
    return hash !== undefined && BATCH_WASM_HASHES.includes(hash);
  };
  const tokens = smart
    ? [
        ...new Set([
          nativeAsset,
          ...named.scoped.filter((c) => !isBatch(c)),
          ...(options.tokens ?? []).filter((c) => !isBatch(c)),
        ]),
      ].filter((c) => c !== subject)
    : [];

  const probes: Probe[] = [];
  if (smart) {
    const account = (fn: string, args: readonly xdr.ScVal[]) => () =>
      footprintOf(server, network, source, subject, fn, args);
    probes.push({
      what: "the account's rule count",
      read: account("get_context_rules_count", []),
    });
    for (const r of rules) {
      probes.push({ what: `rule ${r.id}`, read: account("get_context_rule", [u32(r.id)]) });
      for (const p of r.policies) {
        const probe = policyProbe(p, r.id, subject);
        if (probe) {
          probes.push({
            what: `the ${pinnedContract(p.address)?.name ?? "policy"} of rule ${r.id}`,
            read: () => footprintOf(server, network, source, p.address, probe.fn, probe.args),
          });
        }
      }
    }
    for (const token of tokens) {
      if (instances.get(token)?.kind === "unreadable") continue;
      probes.push({
        what: `the balance in ${tokenLabel(token)}`,
        token,
        // A balance read names the treasury's entry whether or not it exists: only an entry that is
        // live is something to keep alive. Asked here, right after the read, not after all of them.
        read: async () => {
          const keys = (
            await footprintOf(server, network, source, token, "balance", [addressVal(subject)])
          ).filter((k) => isBalanceKey(k, token));
          if (keys.length === 0) return [];
          const { liveUntil } = await readLiveUntil(server, keys);
          return keys.filter((k) => liveUntil.has(k.toXDR("base64")));
        },
      });
    }
  }

  const footprint: xdr.LedgerKey[] = [];
  const held = new Map<string, boolean>();
  for (const result of await runProbes(probes)) {
    if ("keys" in result) {
      footprint.push(...result.keys);
      if (result.probe.token !== undefined) held.set(result.probe.token, result.keys.length > 0);
    } else if ("archived" in result) {
      footprint.push(
        ...result.archived.entries.map((e) => xdr.LedgerKey.fromXDR(e.keyXdr, "base64")),
      );
      if (result.probe.token !== undefined) held.set(result.probe.token, true);
      notes.push(
        `Entries needed to read ${result.probe.what} are archived: they are listed, and the rest is completed after they are restored.`,
      );
      unchecked.push(`${result.probe.what}: its entries are archived.`);
    } else {
      const text = `${result.probe.what} could not be read (${result.failure}), so its stored entries are not in the list.`;
      notes.push(text);
      unchecked.push(text);
    }
  }
  if (archived) {
    for (const e of archived.entries) footprint.push(xdr.LedgerKey.fromXDR(e.keyXdr, "base64"));
  }
  for (const [a, info] of instances) {
    if (info.kind === "unreadable" && !pinnedContract(a)) {
      notes.push(
        `The instance of ${a} is not live, so the code it runs is not known until it is restored.`,
      );
    }
  }
  const checks = tokens.map((contract): TokenCheck => {
    const h = held.get(contract);
    return { contract, label: tokenLabel(contract), ...(h === undefined ? {} : { held: h }) };
  });
  for (const t of checks) {
    if (t.held === false) {
      notes.push(
        `The treasury holds no ${t.label}: it has no balance entry in it, so there is none to keep alive.`,
      );
    }
  }
  return {
    subject,
    smart,
    rules,
    instances,
    dependencies: buildDependencies({
      subject,
      smart,
      rules,
      instances,
      tokens: checks.filter((t) => t.held !== false).map((t) => t.contract),
      footprint,
    }),
    tokens: checks,
    notes,
    unchecked,
    ...(archived ? { archived } : {}),
  };
}
