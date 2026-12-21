import { Address, authorizeEntry, type Keypair, xdr } from "@stellar/stellar-sdk";
import { concatBytes, equalBytes, fromUtf8, randomBytes, toHex, utf8 } from "../bytes.js";
import { assertSigningPassphrase } from "../network.js";
import { bytes, compareBytes, scStruct, vec } from "../scval.js";
import { sha256, signaturePayload } from "./digest.js";

/**
 * Delegated signers of an OpenZeppelin 0.8.0 account authorize through a nested
 * entry of their own: the account calls `require_auth_for_args((preimage,))` for
 * the delegate, so the transaction carries one extra authorization entry per
 * delegate, whose invocation is `ACCOUNT.__check_auth(preimage)`. Simulation does
 * not return these entries, so they are built here. This is the legacy delegation
 * flow, not the CAP-71 with-delegates credential.
 */

/** A random positive 63 bit nonce, unique per entry. */
export function randomNonce(): bigint {
  const raw = BigInt(`0x${toHex(randomBytes(8))}`);
  return BigInt.asUintN(63, raw);
}

/**
 * The nonce of a delegate's entry when the key signs somewhere this program cannot see (a wallet, a
 * signature pasted back): derived from the proposal's digest and the delegate, so the entry the
 * wallet was shown can be rebuilt exactly when its signature arrives, with nothing kept in between.
 * The signature binds the digest, so a nonce that anyone can compute lets no one sign for the key.
 */
export function derivedNonce(digest: Uint8Array, delegate: string): bigint {
  const h = sha256(concatBytes(utf8("motion-carried delegated entry"), digest, utf8(delegate)));
  return BigInt.asUintN(63, BigInt(`0x${toHex(h.subarray(0, 8))}`));
}

export interface NestedEntryParams {
  readonly delegate: string;
  readonly account: string;
  /** The AuthDigestPreimage value from the proposal. */
  readonly preimage: xdr.ScVal;
  readonly expiryLedger: number;
  readonly nonce?: bigint;
}

/** An unsigned nested entry: address-bound credentials for the delegate, root call `__check_auth(preimage)`. */
export function buildNestedEntry(p: NestedEntryParams): xdr.SorobanAuthorizationEntry {
  const credentials = xdr.SorobanCredentials.sorobanCredentialsAddressV2(
    new xdr.SorobanAddressCredentials({
      address: new Address(p.delegate).toScAddress(),
      nonce: xdr.Int64.fromString((p.nonce ?? randomNonce()).toString()),
      signatureExpirationLedger: p.expiryLedger,
      signature: xdr.ScVal.scvVoid(),
    }),
  );
  const rootInvocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(p.account).toScAddress(),
        functionName: "__check_auth",
        args: [p.preimage],
      }),
    ),
    subInvocations: [],
  });
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation });
}

/** What a delegate must check before signing: the entry is exactly `ACCOUNT.__check_auth(preimage)` for it. */
export function nestedEntryMatches(
  entry: xdr.SorobanAuthorizationEntry,
  expected: { delegate: string; account: string; preimage: xdr.ScVal; expiryLedger: number },
): boolean {
  if (entry.credentials.type !== "sorobanCredentialsAddressV2") return false;
  const cred = entry.credentials.addressV2;
  if (Address.fromScAddress(cred.address).toString() !== expected.delegate) return false;
  if (cred.signatureExpirationLedger !== expected.expiryLedger) return false;
  const root = entry.rootInvocation;
  if (root.subInvocations.length !== 0) return false;
  if (root.function.type !== "sorobanAuthorizedFunctionTypeContractFn") return false;
  const fn = root.function.contractFn;
  return (
    Address.fromScAddress(fn.contractAddress).toString() === expected.account &&
    fromUtf8(fn.functionName.bytes) === "__check_auth" &&
    fn.args.length === 1 &&
    equalBytes((fn.args[0] as xdr.ScVal).toXDR(), expected.preimage.toXDR())
  );
}

/** A delegate that is a plain G key signs its entry the standard way. */
export function signNestedWithKeypair(
  entry: xdr.SorobanAuthorizationEntry,
  keypair: Keypair,
  expiryLedger: number,
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  assertSigningPassphrase(networkPassphrase);
  return authorizeEntry(entry, keypair, expiryLedger, networkPassphrase);
}

export interface ClassicKeySignature {
  readonly publicKey: Uint8Array;
  readonly signature: Uint8Array;
}

/**
 * Signature value of a G account that is itself a multisig: a vector of
 * `{public_key, signature}` maps sorted by public key bytes. The classic
 * thresholds and weights of that account decide whether it is enough.
 */
export function classicSignatureVector(sigs: readonly ClassicKeySignature[]): xdr.ScVal {
  const sorted = [...sigs].sort((a, b) => compareBytes(a.publicKey, b.publicKey));
  return vec(
    sorted.map((s) => scStruct({ public_key: bytes(s.publicKey), signature: bytes(s.signature) })),
  );
}

/** Sign a nested entry as a classic multisig account, with several of its keys. */
export function signNestedAsClassicAccount(
  entry: xdr.SorobanAuthorizationEntry,
  classicAccount: string,
  keypairs: readonly Keypair[],
  expiryLedger: number,
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  assertSigningPassphrase(networkPassphrase);
  if (keypairs.length === 0) throw new Error("A classic multisig delegate needs at least one key");
  const keys = new Set(keypairs.map((k) => k.publicKey()));
  if (keys.size !== keypairs.length) throw new Error("The same key was given twice");
  const payload = signaturePayload(entry, expiryLedger, networkPassphrase);
  const value = classicSignatureVector(
    keypairs.map((k) => ({
      publicKey: k.rawPublicKey(),
      signature: k.sign(payload),
    })),
  );
  return authorizeEntry(
    entry,
    async () => ({ signatureScVal: value, address: classicAccount }),
    expiryLedger,
    networkPassphrase,
    classicAccount,
  );
}
