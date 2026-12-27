import { NotFoundError } from "@stellar/stellar-sdk";
import { tokensNamed } from "../accounts/decode.js";
import type { TokenUnits } from "../accounts/decode-support.js";
import { liveLintContext } from "../accounts/pins.js";
import type { RuleView } from "../accounts/rules.js";
import type { SignerRef } from "../accounts/signers.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { loadClassicAccount } from "../classic/account.js";
import type { NetworkConfig } from "../network.js";
import { readTokenUnits } from "../payout/facts.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { NATIVE_UNITS } from "../proposals/screen.js";
import { AccountNotFound, readSmartState } from "../proposals/state.js";
import { ReadRefused } from "../refused.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import type { AuthorityInput } from "./map.js";

/** How a signer is written on screen, when the default (the whole key) is not wanted. */
export interface AuthorityLabels {
  /** A classic account's signer key. */
  readonly classic?: (key: string) => string;
  /** A smart treasury's signer. */
  readonly smart?: (s: SignerRef) => string;
}

/** The units to write spending limits in: the network's own asset and the tokens the rules name, read from the chain. */
async function unitsOf(
  rpc: NonNullable<ChainReaders["rpc"]>,
  network: NetworkConfig,
  rules: readonly RuleView[],
): Promise<TokenUnits> {
  try {
    const read = await readTokenUnits(rpc, network, TESTNET_READ_SOURCE, tokensNamed([], rules));
    return { ...NATIVE_UNITS, ...read.units };
  } catch {
    // an amount is then written in base units
    return NATIVE_UNITS;
  }
}

/** An input read without labels, with the given labels put on it. */
export function withAuthorityLabels(
  input: AuthorityInput,
  labels: AuthorityLabels,
): AuthorityInput {
  if (input.kind === "classic") {
    return labels.classic ? { ...input, labelOf: labels.classic } : input;
  }
  return labels.smart ? { ...input, label: labels.smart } : input;
}

/**
 * A treasury as the chain has it, ready for `buildAuthorityMap` and the drills: a classic account
 * (G address) from Horizon, a smart treasury (C address) from the RPC, which is read on the test
 * network only because the registry of policy contracts is a testnet one. Nothing is signed or sent.
 * Throws `AccountNotFound` for an address the network does not have and `ReadRefused` for a read
 * it cannot make.
 */
export async function readAuthorityInput(
  readers: ChainReaders,
  network: NetworkConfig,
  address: string,
  classic: boolean,
  labels: AuthorityLabels = {},
  /** Rules a caller has already started reading, for a smart treasury: they are not read again. */
  shared: { readonly rules?: Promise<readonly RuleView[]> } = {},
): Promise<AuthorityInput> {
  if (classic) {
    if (!readers.horizon)
      throw new ReadRefused("A classic account is read through Horizon, and none was given.");
    try {
      const account = await loadClassicAccount(readers.horizon, address);
      return {
        kind: "classic",
        account,
        ...(labels.classic ? { labelOf: labels.classic } : {}),
      };
    } catch (e) {
      if (
        e instanceof NotFoundError ||
        (e as { response?: { status?: number } }).response?.status === 404
      ) {
        throw new AccountNotFound(address, "classic");
      }
      throw e;
    }
  }
  if (network.name !== "testnet") {
    throw new ReadRefused(
      "A smart treasury is read on the test network only: the product has no registry of policy contracts on mainnet. A classic account (G address) can be mapped on either.",
    );
  }
  if (!readers.rpc)
    throw new ReadRefused("A smart treasury is read through a Soroban RPC, and none was given.");
  const state = await readSmartState(
    readers.rpc,
    network,
    address,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    {
      units: NATIVE_UNITS,
      headroomMayFail: true,
      ...(readers.horizon ? { horizon: readers.horizon } : {}),
      ...(shared.rules ? { rules: shared.rules } : {}),
    },
  );
  const [lint, units] = await Promise.all([
    liveLintContext(readers.rpc, address, state.rules),
    unitsOf(readers.rpc, network, state.rules),
  ]);
  return {
    kind: "smart",
    account: address,
    state: { ...state, units },
    batchContracts: lint.batchContracts ?? [],
    ...(labels.smart ? { label: labels.smart } : {}),
  };
}
