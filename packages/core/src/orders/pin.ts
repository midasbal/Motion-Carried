import type { NetworkConfig } from "../network.js";

/**
 * The standing order policy: a contract installed alone on a rule of a treasury that has no
 * signers, scoped to one token, which lets anyone send exactly one payment (token, payee and
 * amount fixed) no sooner than every period, a set number of times. The product relies on it by its
 * code, not by an address: a policy contract at any address counts only when the code it runs is
 * the build below (sha256 of contracts/standing-order, release build, recorded in its build.json).
 */
export const STANDING_ORDER_WASM_HASH =
  "855c61b7dd0ab3f9a8865b8b1420563079aca861f76cfa698530add8bb02865a";

/** The size of that build in bytes, as recorded with it. */
export const STANDING_ORDER_WASM_BYTES = 15_567;

/** True when the hash is the pinned build of the standing order policy. */
export const isStandingOrderWasm = (hash: string): boolean =>
  hash.trim().toLowerCase() === STANDING_ORDER_WASM_HASH;

/**
 * The shared deployment of the policy on each network. Testnet: one instance of the pinned build,
 * deployed by a throwaway key; a claim reads it from the network and checks the code it runs.
 * Mainnet has none (the product only reads there). A network with no address says so through
 * `notDeployedMessage` and never guesses one.
 */
const DEPLOYMENTS: Readonly<Record<string, string>> = {
  testnet: "CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM",
  mainnet: "",
};

/** The shared standing order policy of a network, or undefined when it is not deployed there yet. */
export function standingOrderPolicy(network: NetworkConfig): string | undefined {
  const address = DEPLOYMENTS[network.name];
  return address === undefined || address === "" ? undefined : address;
}

/** The one sentence every path that needs the policy's address says while there is none. */
export const notDeployedMessage = (network: NetworkConfig): string =>
  `The standing order policy is not deployed on ${network.name} yet, so no standing order can be created here. Its code is pinned (${STANDING_ORDER_WASM_HASH}); an address is pinned when it is deployed.`;
