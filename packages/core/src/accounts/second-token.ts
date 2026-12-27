import { type rpc, scValToNative } from "@stellar/stellar-sdk";
import { readContract } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { readContractDecimals } from "../payout/facts.js";
import { parseAmount, parseAsset, tokenContractOf } from "../payout/list.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { PERIOD_DAY_LEDGERS, type PlanToken } from "./create-plan.js";
import { MAX_RULE_NAME_BYTES } from "./linter.js";
import { readWasmHashes } from "./wasm-hashes.js";

/** What a person types to add a second token to a new treasury. */
export interface SecondTokenInput {
  /** A token contract address (C...) or an issued asset (CODE:ISSUER). */
  readonly token: string;
  /** The most a payout rule lets through each period, in whole units of this token. Empty means no limit, only when `noLimit`. */
  readonly limit: string;
  readonly noLimit?: boolean;
  readonly periodLedgers?: number;
}

/** A second token the plan cannot take: one sentence, nothing sent. */
export class SecondTokenRefused extends Error {
  override readonly name = "SecondTokenRefused";
}

/** The rule is named "payout LABEL" and a rule name holds at most this many bytes. */
const LABEL_BYTES = MAX_RULE_NAME_BYTES - "payout ".length;

const asLabel = (text: unknown): string | undefined =>
  typeof text === "string" &&
  /^[\x21-\x7e]+$/.test(text) &&
  new TextEncoder().encode(text).length <= LABEL_BYTES
    ? text
    : undefined;

/**
 * What both front ends say of a token contract that does not report its decimals. Nothing is
 * created, and neither the command line nor the page deploys the contract of an issued asset: a
 * contract that is not deployed answers nothing, so it lands here too.
 */
export const noDecimalsSentence = (contract: string): string =>
  `The token ${contract} did not report its decimals, so an amount cannot be written for it. Nothing was created.`;

/**
 * The plan's token entry for a second token, read from the chain the way the command line's
 * `--token` is: the contract is asked for its decimals (a limit is written in the token's own
 * units) and, for a label, its symbol. An issued asset is written CODE:ISSUER and means its asset
 * contract. Refused in one sentence: an address that is not a token contract (it reports no
 * decimals), a treasury (it runs the treasury's own code), the native asset (XLM is already in the
 * plan), and a limit that is not an amount. The result goes into the same creation plan as any
 * token; nothing here sends anything.
 */
export async function resolveSecondToken(
  server: rpc.Server,
  network: NetworkConfig,
  input: SecondTokenInput,
): Promise<PlanToken> {
  const text = input.token.trim();
  let asset: ReturnType<typeof parseAsset>;
  try {
    asset = parseAsset(text);
  } catch {
    throw new SecondTokenRefused(
      `"${text}" is not a token: write a token contract address (C...) or an issued asset as CODE:ISSUER.`,
    );
  }
  const contract = tokenContractOf(asset, network.passphrase);
  if (contract === TESTNET_CONTRACTS.nativeAsset || asset.kind === "native") {
    throw new SecondTokenRefused(
      "XLM is already in the plan; add a different token, or leave this field empty.",
    );
  }
  const hashes = await readWasmHashes(server, [contract]);
  if (hashes[contract] === TESTNET_CONTRACTS.accountWasmHash) {
    throw new SecondTokenRefused(
      `${contract} is a treasury, not a token: a payout rule scoped on it would not pay anything.`,
    );
  }
  const decimals = await readContractDecimals(server, network, TESTNET_READ_SOURCE, contract);
  if (decimals === undefined) throw new SecondTokenRefused(noDecimalsSentence(contract));
  let label: string | undefined = asset.kind === "issued" ? asLabel(asset.code) : undefined;
  let ownName = false;
  if (label === undefined) {
    try {
      label = asLabel(
        scValToNative(
          await readContract(server, network, TESTNET_READ_SOURCE, contract, "symbol", []),
        ),
      );
      ownName = label !== undefined;
    } catch {
      // A token that does not name itself is called by its address's last characters.
    }
  }
  if (label === undefined || label === "XLM") {
    label = `T${contract.slice(-5)}`;
    ownName = false;
  }
  if (input.noLimit && input.limit.trim() !== "") {
    throw new SecondTokenRefused("Give either a limit or no limit for the second token, not both.");
  }
  if (!input.noLimit && input.limit.trim() === "") {
    throw new SecondTokenRefused(
      "Give the most a payout rule lets through each period for the second token, or tick no limit.",
    );
  }
  let limit: bigint | null = null;
  if (!input.noLimit) {
    try {
      limit = parseAmount(input.limit.trim(), decimals);
    } catch (e) {
      throw new SecondTokenRefused(
        `The second token's limit: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return {
    contract,
    label,
    ...(ownName ? { ownName: true as const } : {}),
    decimals,
    limit,
    periodLedgers: input.periodLedgers ?? PERIOD_DAY_LEDGERS,
  };
}
