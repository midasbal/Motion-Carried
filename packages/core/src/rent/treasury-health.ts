import { StrKey } from "@stellar/stellar-sdk";
import { contractOfAsset } from "../books/read.js";
import type { NetworkConfig } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { AccountNotFound } from "../proposals/state.js";
import { ReadRefused } from "../refused.js";
import {
  type ClassicHealth,
  type ContractHealth,
  classicHealth,
  contractHealth,
  type HealthOptions,
} from "./health.js";
import { renderClassicHealth, renderHealth, type Surface } from "./render.js";

/**
 * How long a treasury's chain entries will live, from the reader that fits it: Horizon's reserve
 * and subentries for a classic account (G address, no rent), the RPC's time to live of every
 * contract entry it depends on for a contract (C address). Read only. Throws `AccountNotFound` for
 * a classic account the network does not have, `RentRefused` for a horizon the network cannot
 * hold, and `ReadRefused` when the reader that is needed was not given.
 */
export async function readTreasuryHealth(
  readers: ChainReaders,
  network: NetworkConfig,
  address: string,
  options: HealthOptions = {},
): Promise<ContractHealth | ClassicHealth> {
  if (StrKey.isValidEd25519PublicKey(address)) {
    if (!readers.horizon)
      throw new ReadRefused("A classic account is read through Horizon, and none was given.");
    try {
      return await classicHealth(readers.horizon, network, address);
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) {
        throw new AccountNotFound(address, "classic");
      }
      throw e;
    }
  }
  if (!readers.rpc)
    throw new ReadRefused(
      `The ${network.name} has no Soroban RPC to read a contract through, and none was given.`,
    );
  return contractHealth(readers.rpc, network, address, options);
}

/** The health screen in words, for either kind of treasury. */
export const renderTreasuryHealth = (
  h: ContractHealth | ClassicHealth,
  surface: Surface = "command-line",
): string => (h.kind === "classic" ? renderClassicHealth(h) : renderHealth(h, surface));

/** The token contracts behind assets given as a contract address or CODE:ISSUER; anything else is refused. */
export function tokenContracts(assets: readonly string[], passphrase: string): string[] {
  return assets.map((asset) => {
    const contract = StrKey.isValidContract(asset) ? asset : contractOfAsset(asset, passphrase);
    if (contract === undefined) {
      throw new ReadRefused(`"${asset}" is not a token: give a contract address or CODE:ISSUER.`);
    }
    return contract;
  });
}

/** The token contracts the pool's books show the treasury has moved: a smart treasury's tokens are not listed on the chain. */
export async function poolTokenContracts(
  client: PoolClient,
  passphrase: string,
  treasury: string,
): Promise<string[]> {
  const out = new Set<string>();
  for (const m of await client.movements(treasury)) {
    const contract = contractOfAsset(m.asset, passphrase);
    if (contract !== undefined && StrKey.isValidContract(contract)) out.add(contract);
  }
  return [...out];
}
