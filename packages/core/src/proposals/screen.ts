import { Address, xdr } from "@stellar/stellar-sdk";
import { tokensNamed } from "../accounts/decode.js";
import type { TokenUnits } from "../accounts/decode-support.js";
import { NATIVE_UNIT, type UnitFormat } from "../accounts/headroom.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import {
  classicProvenance,
  provenanceIdOf,
  smartProvenance,
  smartVerifiersOf,
} from "../books/provenance.js";
import type { NetworkConfig } from "../network.js";
import { readTokenUnits } from "../payout/facts.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import type { ChainReaders } from "./inflight.js";
import { isSmartChunk, type Proposal, type TreasuryRef } from "./model.js";
import type { RevalidationState } from "./revalidate.js";
import { readClassicState, readSmartState } from "./state.js";
import { type CarriedApprovers, inspectProposal, type ProposalView } from "./view.js";

/** The units a smart treasury's amounts are written in before anything is read: the network's own asset. */
export const NATIVE_UNITS: TokenUnits = { [TESTNET_CONTRACTS.nativeAsset]: NATIVE_UNIT };

/** Why the chain is not asked when no reader was given, in the sentence a screen says it with. */
const NO_READER = "no chain reader was given";

/** What the chain said about the treasury: its state, or why there is none. */
export interface StateRead {
  readonly state: RevalidationState | undefined;
  /** Set when a read was tried and failed; absent where there is no reader to ask. */
  readonly failure?: string;
}

/** What a screen of a proposal shows and what it could not check. */
export interface ProposalScreen {
  readonly view: ProposalView;
  /** True when the treasury's state was read and failed: the view is not a check of the live rules. */
  readonly stateFailed: boolean;
  /** Plain sentences about what could not be read, to show with the view. */
  readonly notes: readonly string[];
  /** The treasury's state this screen was made from (with the token units its amounts are written in); absent when it was not read or failed. */
  readonly state?: RevalidationState;
}

export interface ScreenOptions {
  /** Why nothing is read when there are no readers, in a few words ("this ran with --offline"). */
  readonly notRead?: string;
}

/**
 * The treasury as it is now, for a decode that names live rules and limits. Without readers, or
 * for a smart treasury on a network whose policy contracts the product does not know, no state.
 */
/**
 * The policy contracts a smart proposal installs: the keys of the policies of an `add_context_rule`
 * and the policy of an `add_policy`. Their code has to be read to tell what each one is (a standing
 * order policy is known by its code, not by an address).
 */
export function policiesInstalledBy(p: Pick<Proposal, "treasury" | "chunks">): string[] {
  const out = new Set<string>();
  for (const c of p.chunks) {
    if (!isSmartChunk(c.signable)) continue;
    const { call } = c.signable;
    if (call.contract !== p.treasury) continue;
    try {
      const args = call.args.map((a) => xdr.ScVal.fromXDR(a, "base64"));
      if (call.function === "add_context_rule" && args[4]?.type === "scvMap") {
        for (const e of args[4].map ?? []) out.add(addrText(e.key));
      } else if (call.function === "add_policy" && args[1]) {
        out.add(addrText(args[1]));
      }
    } catch {
      // an unreadable call is shown as such by the decode
    }
  }
  return [...out].filter((a) => a !== "");
}

const addrText = (v: xdr.ScVal): string => {
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return "";
  }
};

export async function readTreasuryState(
  readers: ChainReaders | undefined,
  network: NetworkConfig,
  p: TreasuryRef,
  installing: readonly string[],
): Promise<StateRead & { readonly note?: string }> {
  try {
    if (p.kind === "smart") {
      if (network.name !== "testnet" || !readers?.rpc) return { state: undefined };
      return {
        state: await readSmartState(
          readers.rpc,
          network,
          p.treasury,
          TESTNET_READ_SOURCE,
          TESTNET_POLICIES,
          {
            units: NATIVE_UNITS,
            ...(readers.horizon ? { horizon: readers.horizon } : {}),
            alsoCheck: [...installing],
          },
        ),
      };
    }
    if (!readers?.horizon) return { state: undefined };
    return { state: await readClassicState(readers.horizon, p.treasury) };
  } catch (e) {
    const failure = e instanceof Error ? e.message : String(e);
    return {
      state: undefined,
      failure,
      note: `Could not read the treasury from the chain (${failure}). The screen below shows only what the proposal itself holds: the live rules, the lockout check, the spending room and the contract code are NOT checked.`,
    };
  }
}

/**
 * The units to write the amounts of a smart proposal in: the network's own asset, plus the tokens
 * the proposal and the treasury's spending limits name, read from the chain. A token whose
 * decimals cannot be read is said so, and its amounts stay in base units.
 */
async function unitsFor(
  readers: ChainReaders | undefined,
  network: NetworkConfig,
  p: Proposal,
  state: RevalidationState | undefined,
  notRead: string,
): Promise<{ units: TokenUnits; note?: string }> {
  const chunks = p.chunks.flatMap((c) => (isSmartChunk(c.signable) ? [c.signable] : []));
  const tokens = tokensNamed(chunks, state && "rules" in state ? state.rules : []);
  let units: Record<string, UnitFormat> = { ...NATIVE_UNITS };
  let why = notRead;
  if (readers?.rpc) {
    try {
      units = {
        ...units,
        ...(await readTokenUnits(readers.rpc, network, TESTNET_READ_SOURCE, tokens)).units,
      };
      why = "the chain did not answer for it";
    } catch (e) {
      why = `the chain could not be read (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const unread = tokens.filter((t) => units[t] === undefined);
  if (unread.length === 0) return { units };
  return {
    units,
    note: `The decimals of ${unread.join(", ")} could not be read (${why}), so amounts of ${unread.length === 1 ? "that token are" : "those tokens are"} shown in base units.`,
  };
}

/**
 * A proposal as the chain stands now: the treasury's state read through `readers`, the token units
 * its amounts are written in, and the decode checked against both. Never throws for a chain that
 * cannot be read: what could not be checked is in `notes` and `stateFailed`.
 */
export async function screenOfProposal(
  readers: ChainReaders | undefined,
  network: NetworkConfig,
  p: Proposal,
  opts: ScreenOptions = {},
): Promise<ProposalScreen> {
  const done = p.chunks.every((c) => c.state === "executed");
  const read: Awaited<ReturnType<typeof readTreasuryState>> = done
    ? { state: undefined }
    : await readTreasuryState(readers, network, p, policiesInstalledBy(p));
  const notes = read.note ? [read.note] : [];
  let units: TokenUnits | undefined;
  if (p.kind === "smart" && network.name === "testnet") {
    const got = await unitsFor(readers, network, p, read.state, opts.notRead ?? NO_READER);
    units = got.units;
    if (got.note) notes.push(got.note);
  }
  const state =
    units && read.state && "rules" in read.state ? { ...read.state, units } : read.state;
  const carried = await readCarried(readers, network, p);
  if (carried.note) notes.push(carried.note);
  return {
    view: inspectProposal(p, state, units, carried.approvers),
    stateFailed: read.failure !== undefined,
    notes,
    ...(state ? { state } : {}),
  };
}

/**
 * Read the transactions that ran the executed chunks and say which of the proposal's approvals each
 * one carried. The transaction is the only record of that: the rules may have changed since.
 */
async function readCarried(
  readers: ChainReaders | undefined,
  network: NetworkConfig,
  p: Proposal,
): Promise<{ approvers?: CarriedApprovers; note?: string }> {
  const ran = p.chunks.filter((c) => c.state === "executed" && c.txHash !== undefined);
  const horizon = readers?.horizon;
  if (ran.length === 0 || !horizon || p.approvals.length === 0) return {};
  const verifiers = smartVerifiersOf(network);
  const signers = [...new Set(p.approvals.map((a) => a.signer))];
  const found = new Map(
    signers.map((s) => [s, { read: new Set<number>(), carried: new Set<number>() }]),
  );
  try {
    for (const c of ran) {
      const hash = c.txHash as string;
      const tx = await horizon.transactions().transaction(hash).call();
      const inside =
        p.kind === "smart"
          ? smartProvenance(tx.envelope_xdr, network.passphrase, hash, p.treasury, verifiers)
          : classicProvenance(
              tx.envelope_xdr,
              network.passphrase,
              hash,
              signers.map((key) => ({ key, weight: 1 })),
            );
      if (inside.kind === "unrecognized") continue;
      const ids = new Set(inside.approvers.map((a) => a.signer));
      for (const s of signers) {
        const at = found.get(s);
        at?.read.add(c.index);
        if (ids.has(provenanceIdOf(s, verifiers))) at?.carried.add(c.index);
      }
    }
  } catch (e) {
    return {
      note: `Which approvals the executed transaction carried could not be read (${e instanceof Error ? e.message : String(e)}).`,
    };
  }
  return { approvers: found };
}

/** The view alone, for a caller that has nowhere to say what could not be read. */
export async function viewOfProposal(
  readers: ChainReaders | undefined,
  network: NetworkConfig,
  p: Proposal,
  opts: ScreenOptions = {},
): Promise<ProposalView> {
  return (await screenOfProposal(readers, network, p, opts)).view;
}
