import {
  Address,
  Operation,
  type rpc,
  type SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { BATCH_WASM_HASHES, pinnedContract } from "../accounts/registry.js";
import { type PolicyDirectory, type RuleView, readAccountRules } from "../accounts/rules.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { toHex } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import { address as addressVal, u32 } from "../scval.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { ArchivedEntryError, describeLedgerKey, labelOfContract } from "./archived.js";
import { codeKey, instanceKey, isRentKey, simulationAccount } from "./ttl.js";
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
  /** Keys a read of the account and its policies touches, from simulation footprints. Anything without rent is ignored. */
  readonly footprint: readonly xdr.LedgerKey[];
}

/**
 * Every entry whose archival would stop the treasury: the contract's instance and code; each policy
 * and signature verifier its rules use (instance and code); each contract a rule covers (the batch
 * contract with its code, a token with its instance, and its code when it has one); and the stored
 * data a read of them touches. No duplicates. Pure: the reading is done by `listDependencies`.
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
  for (const p of named.policies) set(p, "policy", pinnedContract(p)?.name ?? "policy contract");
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
        c === TESTNET_CONTRACTS.nativeAsset ? "native asset contract (XLM)" : "token contract",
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
  for (const key of input.footprint) {
    if (!isRentKey(key)) continue;
    const ref = describeLedgerKey(key, (a) => labels.get(a));
    if (out.has(ref.keyXdr)) continue;
    const owner = ref.address === undefined ? undefined : roles.get(ref.address);
    add({
      ...ref,
      role: ref.kind === "contract-data" ? "storage" : (owner ?? "storage"),
    });
  }
  return [...out.values()];
}

/** The keys a read of a contract function touches, from a simulation. A read that fails or returns nothing touches none. */
async function footprintOf(
  server: rpc.Server,
  network: NetworkConfig,
  contract: string,
  fn: string,
  args: readonly xdr.ScVal[],
): Promise<xdr.LedgerKey[]> {
  const tx = new TransactionBuilder(simulationAccount(), {
    fee: "1000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args: [...args] }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if ("error" in sim) return [];
  const data = (sim as { transactionData?: SorobanDataBuilder }).transactionData;
  if (!data) return [];
  return [...data.getReadOnly(), ...data.getReadWrite()];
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

export interface DependencyList {
  readonly subject: string;
  readonly smart: boolean;
  readonly rules: readonly RuleView[];
  /** What each contract named (the subject, policies, verifiers and covered contracts) runs. */
  readonly instances: ReadonlyMap<string, InstanceInfo>;
  readonly dependencies: readonly Dependency[];
  /** Plain sentences about what could not be read, so a short list is never mistaken for a complete one. */
  readonly notes: readonly string[];
  /** Set when reading the rules stopped on an archived entry: the list then holds what was known. */
  readonly archived?: ArchivedEntryError;
}

export interface ListOptions {
  /** Which policy contracts are which kind (default: the testnet ones). */
  readonly directory?: PolicyDirectory;
  readonly source?: string;
}

/**
 * Read a contract and list every entry it depends on (see `buildDependencies`). A contract that is
 * not a smart account is listed by its own instance and code. A treasury whose own entries are
 * archived cannot be read: the archived entries the network names are listed and the note says so.
 */
export async function listDependencies(
  server: rpc.Server,
  network: NetworkConfig,
  subject: string,
  options: ListOptions = {},
): Promise<DependencyList> {
  new Address(subject);
  const directory = options.directory ?? TESTNET_POLICIES;
  const source = options.source ?? TESTNET_READ_SOURCE;
  const notes: string[] = [];
  let rules: RuleView[] = [];
  let smart = false;
  let archived: ArchivedEntryError | undefined;
  try {
    rules = await readAccountRules(server, network, directory, subject, source);
    smart = true;
  } catch (e) {
    if (e instanceof ArchivedEntryError) {
      archived = e;
      notes.push(
        "The rules could not be read because entries are archived: the list holds what is known and is completed after they are restored.",
      );
    } else if (e instanceof Error && /could not be read/.test(e.message)) {
      notes.push(
        "This contract does not answer as a smart account, so it is listed by its own instance and code only.",
      );
    } else {
      throw e;
    }
  }
  const named = contractsOfRules(rules, subject);
  const addresses = [subject, ...named.policies, ...named.verifiers, ...named.scoped];
  const instances = await readInstances(server, addresses);
  const footprint: xdr.LedgerKey[] = [];
  if (smart) {
    const probes: Promise<xdr.LedgerKey[]>[] = [
      footprintOf(server, network, subject, "get_context_rules_count", []),
    ];
    for (const r of rules) {
      probes.push(footprintOf(server, network, subject, "get_context_rule", [u32(r.id)]));
      for (const p of r.policies) {
        const probe = policyProbe(p, r.id, subject);
        if (probe) probes.push(footprintOf(server, network, p.address, probe.fn, probe.args));
      }
    }
    for (const keys of await Promise.all(probes)) footprint.push(...keys);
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
  return {
    subject,
    smart,
    rules,
    instances,
    dependencies: buildDependencies({ subject, smart, rules, instances, footprint }),
    notes,
    ...(archived ? { archived } : {}),
  };
}
