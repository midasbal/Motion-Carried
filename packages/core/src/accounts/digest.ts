import {
  Account,
  Address,
  buildAuthorizationEntryPreimage,
  hash,
  Operation,
  type rpc,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { address, bytes, scStruct, u32, vec } from "../scval.js";
import type { DigestScheme } from "./registry.js";

/** The value every signer of an OpenZeppelin account approves, built from public data only. */
export function authDigestPreimage(
  account: string,
  ruleIds: readonly number[],
  signaturePayload: Uint8Array,
): xdr.ScVal {
  if (signaturePayload.length !== 32) {
    throw new Error("The signature payload must be 32 bytes");
  }
  return scStruct({
    account: address(account),
    context_rule_ids: vec(ruleIds.map(u32)),
    signature_payload: bytes(signaturePayload),
  });
}

export function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(hash(Buffer.from(data)));
}

export class UnsupportedSchemeError extends Error {
  constructor(scheme: DigestScheme) {
    super(
      `The ${scheme} digest scheme is not implemented yet. Only preimage-v1 accounts can be operated.`,
    );
    this.name = "UnsupportedSchemeError";
  }
}

/**
 * Digest each signer signs, per the account's scheme. preimage-v1 is the
 * OpenZeppelin 0.8.0 scheme (sha256 of the XDR of the preimage struct). The
 * legacy scheme is a typed placeholder until it is verified against a deployed
 * legacy account.
 */
export function authDigest(
  scheme: DigestScheme,
  account: string,
  ruleIds: readonly number[],
  signaturePayload: Uint8Array,
): Uint8Array {
  if (scheme !== "preimage-v1") throw new UnsupportedSchemeError(scheme);
  return sha256(authDigestPreimage(account, ruleIds, signaturePayload).toXDR());
}

/**
 * Hash the network computes for an authorization entry: the signature payload.
 * It depends on the credential type (address or address-bound v2), the nonce,
 * the expiry, the network and the invocation tree.
 */
export function signaturePayload(
  entry: xdr.SorobanAuthorizationEntry,
  expiryLedger: number,
  networkPassphrase: string,
): Uint8Array {
  return sha256(buildAuthorizationEntryPreimage(entry, expiryLedger, networkPassphrase).toXDR());
}

export interface DigestCrossCheck {
  readonly local: string;
  readonly onChain: string;
  readonly matches: boolean;
}

/**
 * Ask the account itself for the digest of a preimage (a read-only simulation)
 * and compare it with the locally computed one. Used by live scripts and before
 * a proposal is published; a mismatch means the account code is not what the
 * registry believes it is.
 */
export async function crossCheckDigest(
  server: rpc.Server,
  networkPassphrase: string,
  params: {
    account: string;
    ruleIds: readonly number[];
    signaturePayload: Uint8Array;
    scheme: DigestScheme;
    /** Any funded account; it only supplies the source of the read-only call. */
    sourceAccount: string;
  },
): Promise<DigestCrossCheck> {
  const local = authDigest(params.scheme, params.account, params.ruleIds, params.signaturePayload);
  const preimage = authDigestPreimage(params.account, params.ruleIds, params.signaturePayload);
  const source = await server.getAccount(params.sourceAccount);
  const tx: Transaction = new TransactionBuilder(
    new Account(source.accountId(), source.sequenceNumber()),
    {
      fee: "100",
      networkPassphrase,
    },
  )
    .addOperation(
      Operation.invokeContractFunction({
        contract: new Address(params.account).toString(),
        function: "auth_digest",
        args: [preimage],
      }),
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if ("error" in sim) throw new Error(`auth_digest simulation failed: ${sim.error}`);
  const retval = sim.result?.retval;
  if (retval?.type !== "scvBytes") throw new Error("auth_digest returned an unexpected value");
  const onChain = Buffer.from(retval.bytes.value).toString("hex");
  const localHex = Buffer.from(local).toString("hex");
  return { local: localHex, onChain, matches: onChain === localHex };
}
