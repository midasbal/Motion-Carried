import type { Horizon } from "@stellar/stellar-sdk";

/** What both public networks set the base reserve to, 0.5 XLM; used only when the network cannot be asked. */
export const DEFAULT_BASE_RESERVE_STROOPS = 5_000_000n;

/** The base reserve the network sets in its latest ledger, in stroops; the default when it cannot be read. */
export async function readBaseReserve(horizon: Horizon.Server): Promise<bigint> {
  try {
    const page = await horizon.ledgers().order("desc").limit(1).call();
    const r = (page.records[0] as { base_reserve_in_stroops?: number } | undefined)
      ?.base_reserve_in_stroops;
    return typeof r === "number" && r > 0 ? BigInt(r) : DEFAULT_BASE_RESERVE_STROOPS;
  } catch {
    return DEFAULT_BASE_RESERVE_STROOPS;
  }
}
