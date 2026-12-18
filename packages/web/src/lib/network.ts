import { assertSigningAllowed, createRpc, TESTNET } from "@motion-carried/core";

/** The web app signs and submits on testnet only; this is the one network it knows. */
export const network = TESTNET;
assertSigningAllowed(network);

export const server = createRpc(network);

export const explorerTx = (hash: string): string =>
  `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerContract = (id: string): string =>
  `https://stellar.expert/explorer/testnet/contract/${id}`;

/** One XLM in stroops. */
export const XLM = 10_000_000n;

/** Parse a decimal amount such as "1.5" into stroops. Throws on anything else. */
export function parseXlm(text: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(text.trim());
  if (!m) throw new Error("Enter an amount like 1 or 2.5 (at most 7 decimals)");
  return BigInt(m[1] as string) * XLM + BigInt((m[2] ?? "").padEnd(7, "0"));
}
