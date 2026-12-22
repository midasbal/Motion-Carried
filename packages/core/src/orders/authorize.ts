import { Address, xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "../bytes.js";
import { i128, scStruct, u32, vec } from "../scval.js";

/**
 * The authorization under which anyone sends an order's payment. The treasury's account contract
 * takes an entry whose signature names the rule to use for each context and carries no signer: the
 * order's rule has none, and its policy decides. The contract's own tests write the entries they
 * accept for a fixed order (contracts/standing-order/vectors.json) and a test here compares these
 * builders with them, byte for byte.
 */

export interface OrderPayment {
  /** The treasury. */
  readonly account: string;
  readonly token: string;
  /** The order's payee as written (G, C, M or W): the address, with its memo id when it has one. */
  readonly payee: string;
  readonly amount: bigint;
  /** The rule that holds the order. */
  readonly ruleId: number;
}

/** What the account reads as `AuthPayload`: the rule of each context, and no signers. */
export const orderSignature = (ruleId: number): xdr.ScVal =>
  scStruct({
    context_rule_ids: vec([u32(ruleId)]),
    signers: xdr.ScVal.scvMap([]),
  });

/** The one call the authorization covers: `token.transfer(account, payee, amount)`, nothing under it. */
export function transferInvocation(p: OrderPayment): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(p.token).toScAddress(),
        functionName: "transfer",
        args: [new Address(p.account).toScVal(), new Address(p.payee).toScVal(), i128(p.amount)],
      }),
    ),
    subInvocations: [],
  });
}

/** The whole entry, for a payment with this nonce and last ledger. */
export function orderAuthorization(
  p: OrderPayment,
  nonce: bigint,
  expirationLedger: number,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(p.account).toScAddress(),
        nonce: xdr.Int64.fromString(nonce.toString()),
        signatureExpirationLedger: expirationLedger,
        signature: orderSignature(p.ruleId),
      }),
    ),
    rootInvocation: transferInvocation(p),
  });
}

/**
 * An entry the network recorded for the payment (its nonce and the kind of credentials are the
 * network's), with the signature the account reads and the last ledger it is valid for. Anything
 * but the one transfer of the order, or an entry for another address, is refused.
 */
export function withRuleSignature(
  entry: xdr.SorobanAuthorizationEntry,
  p: OrderPayment,
  expirationLedger: number,
): xdr.SorobanAuthorizationEntry {
  const c = entry.credentials;
  const creds =
    c.type === "sorobanCredentialsAddress"
      ? c.address
      : c.type === "sorobanCredentialsAddressV2"
        ? c.addressV2
        : undefined;
  if (!creds || Address.fromScAddress(creds.address).toString() !== p.account) {
    throw new Error("The network asked for an authorization of an address other than the treasury");
  }
  const want = transferInvocation(p).toXDR("base64");
  if (entry.rootInvocation.toXDR("base64") !== want) {
    throw new Error(
      "The authorization the network recorded is not exactly the order's one payment",
    );
  }
  const next = new xdr.SorobanAddressCredentials({
    address: creds.address,
    nonce: creds.nonce,
    signatureExpirationLedger: expirationLedger,
    signature: orderSignature(p.ruleId),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      c.type === "sorobanCredentialsAddressV2"
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(next)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(next),
    rootInvocation: entry.rootInvocation,
  });
}

/** A fresh nonce: a positive 63 bit number, unique with overwhelming probability. */
export function freshNonce(): bigint {
  const b = randomBytes(8);
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n & ((1n << 63n) - 1n);
}
