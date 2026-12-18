import type { rpc } from "@stellar/stellar-sdk";
import { fetchContractWasmHash } from "../chain.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";

/**
 * Mapped account wasm hashes. The product acts only on accounts whose code it
 * has verified; any other hash fails closed, because a wrapper or another
 * version can change the digest or the admin paths in ways nothing here can see.
 */
export type DigestScheme = "preimage-v1" | "legacy-concat";

export type SupportStatus =
  /** Digest verified against the account's own auth_digest; proposing and signing allowed. */
  | "supported"
  /** Known code, but not yet verified end to end. Read paths only. */
  | "planned";

export interface MappedWasm {
  readonly hash: string;
  readonly name: string;
  readonly scheme: DigestScheme;
  readonly status: SupportStatus;
  readonly notes: string;
}

const MAPPED: readonly MappedWasm[] = [
  {
    hash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
    name: "OpenZeppelin stellar-accounts 0.8.0 (testnet build)",
    scheme: "preimage-v1",
    status: "supported",
    notes:
      "Digest is sha256 of the XDR of {account, context_rule_ids, signature_payload}. Verified on testnet.",
  },
  {
    hash: "1b5f4534a76322da2ad7c745f6900857a6802b0ca79850c35a03561df997785a",
    name: "Smart account kit build (legacy digest)",
    scheme: "legacy-concat",
    status: "planned",
    notes: "Digest is sha256(payload || XDR(rule ids)). Support needs the legacy digest adapter.",
  },
  {
    hash: "203e2970d9fed24fb5fca2e0aeebb3c1e4648b76dd6601567178e6474c9fec6f",
    name: "Smart account kit build (legacy digest)",
    scheme: "legacy-concat",
    status: "planned",
    notes: "Same legacy digest as the other kit build.",
  },
  {
    hash: "886bcd312f3cf973a8a037479ebf9febe57139e63f109947acce20bd835f3a76",
    name: "Smart Treasury Account (stellar-accounts 0.7.2)",
    scheme: "legacy-concat",
    status: "planned",
    notes: "Legacy digest; wrapper contract with its own admin paths.",
  },
  {
    hash: "6281ecdb2805f07891e261190609dc3768660a9eda4c6d7cf5518d4545ef7646",
    name: "Manatee wallet account",
    scheme: "preimage-v1",
    status: "planned",
    notes:
      "Wrapper around the 0.8.0 digest; admin and keeper paths are not verified, so read-only.",
  },
];

const BY_HASH: ReadonlyMap<string, MappedWasm> = new Map(MAPPED.map((m) => [m.hash, m]));

export class UnsupportedAccountError extends Error {
  readonly wasmHash: string;
  constructor(wasmHash: string, reason: string) {
    super(`Account code ${wasmHash} is not supported: ${reason}`);
    this.name = "UnsupportedAccountError";
    this.wasmHash = wasmHash;
  }
}

const normalize = (hash: string): string => hash.trim().toLowerCase();

export function lookupWasm(hash: string): MappedWasm | undefined {
  return BY_HASH.get(normalize(hash));
}

/** All mapped hashes, for display. */
export function listMappedWasm(): readonly MappedWasm[] {
  return MAPPED;
}

/**
 * The account code must be mapped and verified before the product proposes or
 * signs anything for it. Unknown hashes and planned ones are refused.
 */
export function requireSupportedWasm(hash: string): MappedWasm {
  const found = lookupWasm(hash);
  if (!found) {
    throw new UnsupportedAccountError(
      normalize(hash),
      "the code is unknown, so its digest and admin paths cannot be trusted. The account can be viewed but not operated.",
    );
  }
  if (found.status !== "supported") {
    throw new UnsupportedAccountError(
      found.hash,
      `${found.name} is recognised but not verified yet. ${found.notes}`,
    );
  }
  return found;
}

// ---------------------------------------------------------------- pinned shared contracts

/**
 * The shared contracts a treasury leans on besides its own account: the policies and
 * verifiers deployed on testnet by others, which can be upgraded or replaced behind
 * the same address. Each is pinned by the wasm hash it ran when it was reviewed.
 * `verifyPinnedContracts` reads the chain and reports any that changed, and an
 * address or hash that is not listed here is not trusted.
 */
export type PinnedRole = "policy" | "verifier";

export interface PinnedContract {
  readonly name: string;
  readonly role: PinnedRole;
  readonly address: string;
  /** Hex wasm hash of the contract instance. */
  readonly wasmHash: string;
  /** Where the hash came from. */
  readonly source: string;
}

const READ_ON_CHAIN = "read from the testnet ledger (contract instance entry) on 2026-12-18";

export const PINNED_TESTNET_CONTRACTS: readonly PinnedContract[] = [
  {
    name: "Ed25519 verifier",
    role: "verifier",
    address: TESTNET_CONTRACTS.ed25519Verifier,
    wasmHash: "60e8798db610bdaf3370d39ebda56ee1dc2c15ce1c3a9e28b528bfa24a06b477",
    source: READ_ON_CHAIN,
  },
  {
    name: "WebAuthn verifier",
    role: "verifier",
    address: TESTNET_CONTRACTS.webauthnVerifier,
    wasmHash: "e63a030d0f1a1481e36059a4837c433083b33e704c1f9625b7314795b6d72b76",
    source: READ_ON_CHAIN,
  },
  {
    name: "threshold policy",
    role: "policy",
    address: TESTNET_CONTRACTS.thresholdPolicy,
    wasmHash: "f72a11de6e2d5d2495d98fe61e04cd13544e64156a5a3be83ef8c2e403d14a94",
    source: READ_ON_CHAIN,
  },
  {
    name: "weighted threshold policy",
    role: "policy",
    address: TESTNET_CONTRACTS.weightedThresholdPolicy,
    wasmHash: "79b4e299c39c9bfb7a64d03c896b510cee382770714ac9b2f00ee2c9df4c5d13",
    source: READ_ON_CHAIN,
  },
  {
    name: "spending limit policy",
    role: "policy",
    address: TESTNET_CONTRACTS.spendingLimitPolicy,
    wasmHash: "9bc17db0a804d6c82231a268c43bac1413650ea92cac0022e0d0a3b66ddc8189",
    source: READ_ON_CHAIN,
  },
];

/**
 * Wasm hashes of the batch payout contract. The batch contract is stateless and
 * deployed per treasury, so it is pinned by code, not by address. Source: sha256 of
 * contracts/target/wasm32v1-none/release/motion_carried_batch.wasm built from
 * contracts/batch, read on 2026-12-18, and confirmed equal to the wasm hash of two
 * instances deployed on testnet from that build.
 */
export const BATCH_WASM_HASHES: readonly string[] = [
  "0117ad899cf91d63cc308fac7907771bbda6f9edc62a37b264331a9153f84a5f",
];

const sameAddress = (a: string, b: string): boolean =>
  a.trim().toUpperCase() === b.trim().toUpperCase();

/** The pinned entry for a shared contract address, or undefined when the address is not one of them. */
export function pinnedContract(address: string): PinnedContract | undefined {
  return PINNED_TESTNET_CONTRACTS.find((c) => sameAddress(c.address, address));
}

/** The pinned wasm hash of a known policy contract. Undefined means the policy is not trusted. */
export function knownPolicyWasm(address: string): string | undefined {
  const c = pinnedContract(address);
  return c?.role === "policy" ? c.wasmHash : undefined;
}

/** The pinned wasm hash of a known verifier contract. Undefined means the verifier is not trusted. */
export function knownVerifierWasm(address: string): string | undefined {
  const c = pinnedContract(address);
  return c?.role === "verifier" ? c.wasmHash : undefined;
}

/** True when the hash is a reviewed build of the batch contract. Anything else fails closed. */
export function isKnownBatchWasm(hash: string): boolean {
  return BATCH_WASM_HASHES.includes(normalize(hash));
}

export interface PinnedCheck {
  readonly name: string;
  readonly address: string;
  readonly expected: string;
  /** The hash on chain; absent when it could not be read. */
  readonly actual?: string;
  readonly status: "match" | "mismatch" | "unreadable" | "unknown-batch";
  readonly detail?: string;
}

export interface PinnedReport {
  /** True only when every check matched. An unreadable contract is not ok. */
  readonly ok: boolean;
  readonly checks: readonly PinnedCheck[];
}

/**
 * Read the chain and compare every pinned shared contract (and, when given, the
 * treasury's batch contracts) with its pinned hash. Fails closed: a contract that
 * cannot be read counts as a problem, not as a pass.
 */
export async function verifyPinnedContracts(
  server: rpc.Server,
  opts: { readonly batchContracts?: readonly string[] } = {},
): Promise<PinnedReport> {
  const checks: PinnedCheck[] = [];
  const read = async (address: string): Promise<{ hash?: string; error?: string }> => {
    try {
      return { hash: normalize(await fetchContractWasmHash(server, address)) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };
  for (const c of PINNED_TESTNET_CONTRACTS) {
    const got = await read(c.address);
    checks.push(
      got.hash === undefined
        ? {
            name: c.name,
            address: c.address,
            expected: c.wasmHash,
            status: "unreadable",
            detail: got.error ?? "unreadable",
          }
        : {
            name: c.name,
            address: c.address,
            expected: c.wasmHash,
            actual: got.hash,
            status: got.hash === c.wasmHash ? "match" : "mismatch",
          },
    );
  }
  for (const address of opts.batchContracts ?? []) {
    const got = await read(address);
    checks.push(
      got.hash === undefined
        ? {
            name: "batch contract",
            address,
            expected: BATCH_WASM_HASHES.join(" or "),
            status: "unreadable",
            detail: got.error ?? "unreadable",
          }
        : {
            name: "batch contract",
            address,
            expected: BATCH_WASM_HASHES.join(" or "),
            actual: got.hash,
            status: isKnownBatchWasm(got.hash) ? "match" : "unknown-batch",
          },
    );
  }
  return { ok: checks.every((c) => c.status === "match"), checks };
}
