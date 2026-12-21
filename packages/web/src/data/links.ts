import type { NetworkName } from "@motion-carried/core";

/** The block explorer's name for a network. */
const EXPLORER_NETWORK: Record<NetworkName, string> = { testnet: "testnet", mainnet: "public" };

/** Where a transaction can be read in the public explorer of the network the app is configured for. */
export const explorerTx = (network: NetworkName, hash: string): string =>
  `https://stellar.expert/explorer/${EXPLORER_NETWORK[network]}/tx/${encodeURIComponent(hash)}`;
