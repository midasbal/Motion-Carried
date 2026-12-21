import type { Horizon } from "@stellar/stellar-sdk";
import {
  carriedFee,
  chooseInnerFee,
  chooseMarketFee,
  feePayerRefusal,
  stroopsAsXlm,
} from "../classic/fee.js";
import { readBaseReserve } from "../classic/reserve.js";
import { classicSpendable } from "../classic/spendable.js";
import type { NetworkConfig } from "../network.js";
import { isClassicChunk, type Proposal } from "./model.js";

/**
 * The most one fee-bump of this proposal can bid, in stroops: the account that pays must hold it
 * above its reserve before the network takes the transaction, although only what the ledger needs
 * is charged.
 */
export async function largestBid(
  horizon: Horizon.Server,
  network: NetworkConfig,
  p: Proposal,
  explicitFee?: string,
): Promise<bigint> {
  const market = Number((await chooseMarketFee(horizon, explicitFee)).baseFee);
  let worst = 0n;
  for (const c of p.chunks) {
    if (c.state === "executed" || !isClassicChunk(c.signable)) continue;
    const { total, operations } = carriedFee(c.signable.txXdr, network.passphrase);
    const rate = Math.max(Math.ceil(Number(total) / Math.max(1, operations)), market);
    const bid = BigInt(rate) * BigInt(operations + 1);
    if (bid > worst) worst = bid;
  }
  return worst;
}

/**
 * Why an account cannot pay the fee-bumps of a classic proposal, in a sentence that ends with "Nothing
 * was sent.", or nothing when it can: the account exists, can sign for itself alone and holds the
 * largest bid above its reserve. A read that fails for another reason is thrown.
 */
export async function feePayerProblem(
  horizon: Horizon.Server,
  network: NetworkConfig,
  p: Proposal,
  payer: string,
  explicitFee?: string,
): Promise<string | undefined> {
  try {
    const account = await horizon.loadAccount(payer);
    const spendable = classicSpendable(account, await readBaseReserve(horizon));
    const refusal = feePayerRefusal(
      account,
      payer,
      spendable,
      await largestBid(horizon, network, p, explicitFee),
    );
    return refusal ? `${refusal} Nothing was sent.` : undefined;
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404) {
      return `The key that would pay the fee-bump, ${payer}, has no account on the ${network.name}: fund it first, or use another key. Nothing was sent.`;
    }
    throw e;
  }
}

/** The likely fee of the classic transactions still to send, with who pays and at what rate they are offered. Never a maximum. */
export async function describeFeeBump(
  horizon: Horizon.Server,
  network: NetworkConfig,
  p: Proposal,
  payer: string,
  explicitFee?: string,
): Promise<string> {
  let operations = 0;
  let chunks = 0;
  for (const c of p.chunks) {
    if (c.state === "executed" || !isClassicChunk(c.signable)) continue;
    operations += carriedFee(c.signable.txXdr, network.passphrase).operations;
    chunks++;
  }
  const likely = await chooseInnerFee(horizon);
  const market = await chooseMarketFee(horizon, explicitFee);
  // A fee-bump is charged for its operations plus one for the wrapper.
  const stroops = BigInt(likely.baseFee) * BigInt(operations + chunks);
  return `Fee: likely about ${stroopsAsXlm(stroops)} XLM, paid by ${payer} through a fee-bump around each signed transaction, so this run charges the treasury nothing. It is offered at the market rate of this moment, ${market.baseFee} stroops per operation (${market.basis}); the network charges only what the ledger needs.`;
}
