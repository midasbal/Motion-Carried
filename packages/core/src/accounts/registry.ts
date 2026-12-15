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
