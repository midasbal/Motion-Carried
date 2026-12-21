/**
 * SEP-7 (version 2.1.0) signing links: `web+stellar:tx` with the transaction to sign and nothing
 * else. No callback is given, so nothing has to be hosted. The specification then has the wallet
 * submit what it signed, and no parameter asks it not to: a link is only made where one signature
 * cannot reach the threshold, so the network refuses that submission.
 */

/** The most characters SEP-7 allows for the message a wallet shows. */
export const SEP7_MESSAGE_MAX = 300;

export function sep7SignUri(p: {
  readonly xdr: string;
  readonly networkPassphrase: string;
  readonly message: string;
  /** The key the wallet is asked to sign with. */
  readonly publicKey?: string;
}): string {
  const parts: [string, string][] = [
    ["xdr", p.xdr],
    ["network_passphrase", p.networkPassphrase],
    ["msg", p.message.slice(0, SEP7_MESSAGE_MAX)],
    ...(p.publicKey === undefined ? [] : ([["pubkey", p.publicKey]] as [string, string][])),
  ];
  return `web+stellar:tx?${parts.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

/**
 * Why no link may be made, or undefined when one may. With `only`, the question is asked of that
 * key; without it, of every key that could be the one that signs.
 */
export function sep7Refusal(
  required: number | null,
  signers: readonly { readonly key: string; readonly weight: number; readonly type: string }[],
  only?: string,
): string | undefined {
  if (required === null) {
    return "how much weight this transaction needs is not known, so whether one signature would be enough to send it cannot be told";
  }
  const keys = signers.filter((s) => s.type === "ed25519_public_key" && s.weight > 0);
  if (only !== undefined && !keys.some((s) => s.key === only)) {
    return `${only} is not a key that signs for this account`;
  }
  // With a threshold of 0 the network still takes any one signature.
  const alone = keys.find(
    (s) => (only === undefined || s.key === only) && s.weight >= Math.max(1, required),
  );
  return alone
    ? `${alone.key} has weight ${alone.weight} and this transaction needs ${required}: one signature is enough, so a wallet opening the link would send it, around carried execute and its checks`
    : undefined;
}
