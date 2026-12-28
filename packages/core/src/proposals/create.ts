import { type Memo, Operation, type rpc, type xdr } from "@stellar/stellar-sdk";
import type { BalanceCheckSummary } from "../accounts/balances.js";
import { crossCheckDigest, type DigestCrossCheck } from "../accounts/digest.js";
import {
  batchRuleIds,
  batchTransferCall,
  CHUNK_SIZE_THRESHOLD_ONLY,
  CHUNK_SIZE_WITH_LIMIT,
  checkRecipients,
  type PayoutLine,
  PayoutRefused,
  splitIntoChunks,
  transferCall,
} from "../accounts/payout.js";
import { draftSmartProposal, type SmartCall } from "../accounts/proposal.js";
import { requireSupportedWasm } from "../accounts/registry.js";
import { hasLimit, type PolicyDirectory } from "../accounts/rules.js";
import { fromHex } from "../bytes.js";
import { fetchContractWasmHash } from "../chain.js";

import {
  type ClassicAssetSpec,
  type ClassicPaymentLine,
  classicPaymentOperations,
} from "../classic/operations.js";
import {
  buildClassicProposal,
  type ClassicProposal,
  DEFAULT_CLASSIC_LIFETIME_SECONDS,
  MAX_CLASSIC_LIFETIME_SECONDS,
  MAX_CLASSIC_OPERATIONS,
} from "../classic/proposal.js";
import type { NetworkConfig } from "../network.js";
import { newProposal, type Proposal } from "./model.js";
import { checkSpending, spendingRefusals } from "./spending.js";
import { readSmartState } from "./state.js";

export interface SmartCreateParams {
  readonly account: string;
  /** G address recorded as the drafter. */
  readonly creator: string;
  /** Any funded account; it supplies the source of the recording simulations. */
  readonly sourceAccount: string;
  /** One call per chunk, in the order they will run. */
  readonly calls: readonly SmartCall[];
  /** For each call: one rule id for all its contexts, or one per context in tree order. */
  readonly ruleIds: readonly (number | readonly number[])[];
  /** Unix seconds. */
  readonly now: number;
  readonly label?: string;
  readonly expiryAheadLedgers?: number;
  readonly directory: PolicyDirectory;
  readonly units?: Readonly<Record<string, { symbol?: string; decimals?: number }>>;
  /** The treasury's batch payout contracts, so a batch error code is named for what it is. */
  readonly batchContracts?: readonly string[];
  /**
   * Draft a payout that does not fit the spending room now but would fit before the approvals
   * expire. Off by default: a payout that does not fit now is refused. `carried propose` never
   * sets it.
   */
  readonly allowFitsLater?: boolean;
}

/**
 * Draft a smart-account proposal of one or several chunks. Each chunk is its own signable
 * authorization. The spending headroom check runs over all chunks together, against the live
 * headroom, before the proposal exists; a payout that does not fit the room now is refused, unless
 * `allowFitsLater` is set and it would fit before the approvals expire.
 */
export async function createSmartProposal(
  server: rpc.Server,
  network: NetworkConfig,
  p: SmartCreateParams,
): Promise<Proposal> {
  return (await createSmartProposalChecked(server, network, p)).proposal;
}

/** A drafted proposal and what the balance layer did while drafting it, to print beside the confirm screen. */
export interface CheckedProposal {
  readonly proposal: Proposal;
  /** Over every chunk: tokens compared by balance, tokens checked by events only, and whether the RPC gave no state changes. */
  readonly balances: BalanceCheckSummary;
}

/** The treasury's own digest of a drafted authorization must be the one this library computed. */
export function requireMatchingDigest(cross: DigestCrossCheck): void {
  if (!cross.matches) {
    throw new Error(
      `The treasury computes a different digest (${cross.onChain.slice(0, 16)}) than this library (${cross.local.slice(0, 16)}). Its code is not what the registry expects.`,
    );
  }
}

/** createSmartProposal, also returning the balance-check result (see describeBalanceCheck). */
export async function createSmartProposalChecked(
  server: rpc.Server,
  network: NetworkConfig,
  p: SmartCreateParams,
): Promise<CheckedProposal> {
  if (p.calls.length === 0) throw new Error("A proposal needs at least one call");
  if (p.ruleIds.length !== p.calls.length) {
    throw new Error("Give one rule id entry for each call");
  }
  const wasmHash = await fetchContractWasmHash(server, p.account);
  requireSupportedWasm(wasmHash);
  const chunks = [];
  const checked = new Set<string>();
  const eventsOnly = new Set<string>();
  let unavailable = false;
  for (let i = 0; i < p.calls.length; i++) {
    const draft = await draftSmartProposal(server, network, {
      account: p.account,
      call: p.calls[i] as SmartCall,
      ruleIds: p.ruleIds[i] as number | readonly number[],
      sourceAccount: p.sourceAccount,
      wasmHash,
      ...(p.batchContracts ? { batchContracts: p.batchContracts } : {}),
      ...(p.expiryAheadLedgers === undefined ? {} : { expiryAheadLedgers: p.expiryAheadLedgers }),
    });
    const s = draft.proposal;
    for (const t of draft.balances?.checked ?? []) checked.add(t);
    for (const t of draft.balances?.eventsOnly ?? []) eventsOnly.add(t);
    if (draft.balances?.unavailable) unavailable = true;
    const cross = await crossCheckDigest(server, network.passphrase, {
      account: p.account,
      ruleIds: s.ruleIds,
      signaturePayload: fromHex(s.payload),
      sourceAccount: p.sourceAccount,
    });
    requireMatchingDigest(cross);
    chunks.push(s);
  }

  const state = await readSmartState(server, network, p.account, p.sourceAccount, p.directory, {
    ...(p.units === undefined ? {} : { units: p.units }),
  });
  const check = checkSpending(chunks, state.rules, state.headroom ?? {}, p.units ?? {});
  const expiry = Math.min(...chunks.map((c) => c.expiryLedger));
  const refusals = spendingRefusals(check.problems, expiry, p.allowFitsLater === true);
  if (refusals.length > 0) throw new PayoutRefused(refusals);
  const proposal = newProposal({
    kind: "smart",
    network: network.name,
    creator: p.creator,
    createdAt: p.now,
    chunks,
    ...(p.label === undefined ? {} : { label: p.label }),
    headroom: check.records,
  });
  return {
    proposal,
    balances: { checked: [...checked], eventsOnly: [...eventsOnly], unavailable },
  };
}

export interface SmartPayoutParams {
  readonly account: string;
  readonly creator: string;
  readonly sourceAccount: string;
  readonly token: string;
  readonly lines: readonly PayoutLine[];
  readonly payoutRuleId: number;
  /** With a batch contract, payees go several to a transaction; without it, one per chunk. */
  readonly batch?: { readonly contract: string; readonly ruleId: number };
  /** Override the payees per chunk (never above the measured ceiling). */
  readonly chunkSize?: number;
  readonly now: number;
  readonly label?: string;
  readonly expiryAheadLedgers?: number;
  readonly directory: PolicyDirectory;
  readonly units?: Readonly<Record<string, { symbol?: string; decimals?: number }>>;
  /** See SmartCreateParams: a payout that fits only later is refused unless this is set. */
  readonly allowFitsLater?: boolean;
}

/** Split a payout into chunks and draft it as one proposal. Recipient checks run first. */
export async function createSmartPayout(
  server: rpc.Server,
  network: NetworkConfig,
  p: SmartPayoutParams,
): Promise<Proposal> {
  return (await createSmartPayoutChecked(server, network, p)).proposal;
}

/** createSmartPayout, also returning the balance-check result (see describeBalanceCheck). */
export async function createSmartPayoutChecked(
  server: rpc.Server,
  network: NetworkConfig,
  p: SmartPayoutParams,
): Promise<CheckedProposal> {
  const check = checkRecipients(
    { account: p.account, token: p.token, batchContracts: p.batch ? [p.batch.contract] : [] },
    p.lines,
  );
  if (check.refusals.length > 0) throw new PayoutRefused(check.refusals);
  const state = await readSmartState(server, network, p.account, p.sourceAccount, p.directory, {});
  const payoutRule = state.rules.find((r) => r.id === p.payoutRuleId);
  if (!payoutRule)
    throw new PayoutRefused([`Rule ${p.payoutRuleId} does not exist on the treasury.`]);
  const ceiling = hasLimit(payoutRule) ? CHUNK_SIZE_WITH_LIMIT : CHUNK_SIZE_THRESHOLD_ONLY;
  const size = Math.min(p.chunkSize ?? ceiling, ceiling);
  let calls: SmartCall[];
  let ruleIds: (number | number[])[];
  if (p.batch) {
    const groups = splitIntoChunks(p.lines, size);
    calls = groups.map((g) => batchTransferCall(p.batch?.contract ?? "", p.token, p.account, g));
    ruleIds = groups.map((g) => batchRuleIds(p.batch?.ruleId ?? 0, p.payoutRuleId, g.length));
  } else {
    calls = p.lines.map((l) => transferCall(p.token, p.account, l));
    ruleIds = p.lines.map(() => p.payoutRuleId);
  }
  return createSmartProposalChecked(server, network, {
    account: p.account,
    creator: p.creator,
    sourceAccount: p.sourceAccount,
    calls,
    ruleIds,
    now: p.now,
    directory: p.directory,
    ...(p.label === undefined ? {} : { label: p.label }),
    ...(p.expiryAheadLedgers === undefined ? {} : { expiryAheadLedgers: p.expiryAheadLedgers }),
    ...(p.units === undefined ? {} : { units: p.units }),
    ...(p.batch ? { batchContracts: [p.batch.contract] } : {}),
    ...(p.allowFitsLater === undefined ? {} : { allowFitsLater: p.allowFitsLater }),
  });
}

export interface ClassicCreateParams {
  readonly account: string;
  readonly creator: string;
  /** Current sequence number of the account, as text. */
  readonly accountSequence: string;
  /** One group of operations per chunk, at most 100 each; chunk k uses the k-th next sequence number. */
  readonly groups: readonly (readonly xdr.Operation[])[];
  readonly networkPassphrase: string;
  readonly network: "testnet" | "mainnet";
  /** Unix seconds. */
  readonly now: number;
  /** How long the signed transaction stays valid. Defaults to 72 hours; at most 30 days. */
  readonly lifetimeSeconds?: number;
  /** Stroops per operation the transaction offers (see chooseInnerFee). Defaults to the network minimum, 100. */
  readonly baseFee?: string;
  readonly memo?: Memo;
  /** A memo for each group (a transaction has one memo, so payees with different memos are in different groups). Wins over `memo`. */
  readonly memos?: readonly (Memo | undefined)[];
  readonly label?: string;
}

const memoFor = (p: ClassicCreateParams, k: number): Memo | undefined =>
  p.memos ? p.memos[k] : p.memo;

/** Build a classic proposal: one transaction per group, on consecutive sequence numbers. */
export function createClassicProposal(p: ClassicCreateParams): Proposal {
  const lifetime = p.lifetimeSeconds ?? DEFAULT_CLASSIC_LIFETIME_SECONDS;
  if (!(lifetime > 0) || lifetime > MAX_CLASSIC_LIFETIME_SECONDS) {
    throw new Error(
      `A classic proposal stays valid for at most ${MAX_CLASSIC_LIFETIME_SECONDS / 86400} days: anyone who holds the signed pieces can submit them until then.`,
    );
  }
  const maxTime = p.now + lifetime;
  const chunks = p.groups.map((ops, k) =>
    buildClassicProposal({
      account: p.account,
      accountSequence: (BigInt(p.accountSequence) + BigInt(k)).toString(),
      operations: ops,
      networkPassphrase: p.networkPassphrase,
      minTime: 0,
      maxTime,
      ...(p.baseFee === undefined ? {} : { baseFee: p.baseFee }),
      ...(memoFor(p, k) === undefined ? {} : { memo: memoFor(p, k) as Memo }),
    }),
  );
  return newProposal({
    kind: "classic",
    network: p.network,
    creator: p.creator,
    createdAt: p.now,
    chunks,
    ...(p.label === undefined ? {} : { label: p.label }),
  });
}

/** A classic payout of any size: payments in transactions of at most 100 operations. */
export function createClassicPayout(
  p: Omit<ClassicCreateParams, "groups"> & {
    readonly lines: readonly ClassicPaymentLine[];
    readonly asset?: ClassicAssetSpec;
  },
): Proposal {
  if (p.lines.length === 0) throw new Error("The payout has no recipients");
  const ops = classicPaymentOperations(p.lines, p.asset);
  return createClassicProposal({ ...p, groups: splitIntoChunks(ops, MAX_CLASSIC_OPERATIONS) });
}

export interface ClassicRevocationParams {
  readonly account: string;
  readonly creator: string;
  /** The sequence number the proposal to revoke uses (its transaction's own sequence). */
  readonly sequenceToConsume: string;
  /**
   * Move the account's sequence number to this value instead of only consuming one. To revoke a
   * proposal of several transactions, give the sequence of its last one; zero (the default) consumes
   * only `sequenceToConsume`.
   */
  readonly bumpTo?: string;
  readonly networkPassphrase: string;
  readonly network: "testnet" | "mainnet";
  readonly now: number;
  readonly lifetimeSeconds?: number;
  /** Stroops per operation the revocation offers (see chooseInnerFee). Defaults to the network minimum, 100. */
  readonly baseFee?: string;
  readonly label?: string;
}

/**
 * A classic proposal whose only operation moves the sequence number to zero, which consumes the
 * sequence number and does nothing else. When it runs, every pending proposal that uses that sequence
 * number (or an earlier one) can no longer be submitted, and it needs only the low threshold, which
 * is usually fewer signatures than the payment it revokes. The same property means a single signer
 * who holds the low threshold can do this to anyone's pending classic proposal.
 */
export function createClassicRevocation(p: ClassicRevocationParams): Proposal {
  const consumed = BigInt(p.sequenceToConsume);
  if (consumed < 1n) throw new Error("There is no sequence number to consume");
  return createClassicProposal({
    account: p.account,
    creator: p.creator,
    accountSequence: (consumed - 1n).toString(),
    groups: [[Operation.bumpSequence({ bumpTo: p.bumpTo ?? "0" })]],
    networkPassphrase: p.networkPassphrase,
    network: p.network,
    now: p.now,
    ...(p.lifetimeSeconds === undefined ? {} : { lifetimeSeconds: p.lifetimeSeconds }),
    ...(p.baseFee === undefined ? {} : { baseFee: p.baseFee }),
    label: p.label ?? "Revoke a pending proposal",
  });
}

/** A proposal around one classic transaction made elsewhere and taken in with adoptClassicXdr. */
export function createAdoptedClassicProposal(p: {
  readonly chunk: ClassicProposal;
  readonly creator: string;
  readonly network: "testnet" | "mainnet";
  readonly now: number;
  readonly label?: string;
}): Proposal {
  return newProposal({
    kind: "classic",
    network: p.network,
    creator: p.creator,
    createdAt: p.now,
    chunks: [p.chunk],
    ...(p.label === undefined ? {} : { label: p.label }),
  });
}
