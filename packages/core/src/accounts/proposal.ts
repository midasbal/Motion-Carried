import { Address, Operation, type rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { fromBase64, fromUtf8, toBase64, toHex } from "../bytes.js";
import { fetchContractWasmHash, freshAccount } from "../chain.js";
import { contractErrorFromEvents, explainError } from "../errors.js";
import type { NetworkName } from "../network.js";
import { type NetworkConfig, networkByName } from "../network.js";
import { archivedReadError } from "../rent/archived.js";
import { checkSimulatedBalances } from "./balances.js";
import { authDigest, authDigestPreimage, signaturePayload } from "./digest.js";
import {
  type EventLike,
  expectedTransfers,
  ReconciliationFailed,
  reconcileTransfers,
  transferEventsOf,
} from "./reconcile.js";
import { requireSupportedWasm } from "./registry.js";

/** The highest expiry the network accepts: the current ledger plus this many ledgers. */
export const MAX_EXPIRY_AHEAD_LEDGERS = 3_110_399;
/** Default proposal lifetime: 24 hours at 5 seconds per ledger. */
export const DEFAULT_EXPIRY_AHEAD_LEDGERS = 17_280;

export interface SmartCall {
  readonly contract: string;
  readonly function: string;
  readonly args: readonly xdr.ScVal[];
}

/**
 * A proposal for a smart account, holding public data only and safe to publish.
 * Everything a signer needs to re-derive what they are signing is in here; the
 * digest and the payload are stored for convenience and always recomputed.
 */
export interface SmartProposal {
  readonly version: 1;
  readonly network: NetworkName;
  readonly account: string;
  readonly wasmHash: string;
  readonly call: {
    readonly contract: string;
    readonly function: string;
    readonly args: readonly string[];
  };
  /** One rule id per authorization context of the call, in tree order. */
  readonly ruleIds: readonly number[];
  readonly expiryLedger: number;
  /** Unsigned account authorization entry from the recording simulation (base64 XDR). */
  readonly accountEntry: string;
  /** Hex of the signature payload the network will compute for the account entry. */
  readonly payload: string;
  /** Hex of the digest every signer approves. */
  readonly digest: string;
  /** Base64 XDR of the AuthDigestPreimage value (also the argument of delegated entries). */
  readonly preimage: string;
}

export interface ContextSummary {
  readonly depth: number;
  readonly contract: string;
  readonly function: string;
  readonly args: readonly xdr.ScVal[];
}

type Credentials = xdr.SorobanAddressCredentials;

export function addressCredentials(entry: xdr.SorobanAuthorizationEntry): Credentials | undefined {
  const c = entry.credentials;
  if (c.type === "sorobanCredentialsAddressV2") return c.addressV2;
  if (c.type === "sorobanCredentialsAddress") return c.address;
  return undefined;
}

/** Copy of an entry with a different expiry (and optionally a signature), keeping the credential kind. */
export function rebuildEntry(
  entry: xdr.SorobanAuthorizationEntry,
  changes: { expiryLedger?: number; signature?: xdr.ScVal },
): xdr.SorobanAuthorizationEntry {
  const cred = addressCredentials(entry);
  if (!cred) throw new Error("Only address credentials can be rebuilt");
  const next = new xdr.SorobanAddressCredentials({
    address: cred.address,
    nonce: cred.nonce,
    signatureExpirationLedger: changes.expiryLedger ?? cred.signatureExpirationLedger,
    signature: changes.signature ?? cred.signature,
  });
  const credentials =
    entry.credentials.type === "sorobanCredentialsAddressV2"
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(next)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(next);
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: entry.rootInvocation });
}

const countContexts = (inv: xdr.SorobanAuthorizedInvocation): number =>
  1 + inv.subInvocations.reduce((n, s) => n + countContexts(s), 0);

function walkContexts(
  inv: xdr.SorobanAuthorizedInvocation,
  depth: number,
  out: ContextSummary[],
): void {
  if (inv.function.type === "sorobanAuthorizedFunctionTypeContractFn") {
    const fn = inv.function.contractFn;
    out.push({
      depth,
      contract: Address.fromScAddress(fn.contractAddress).toString(),
      function: fromUtf8(fn.functionName.bytes),
      args: fn.args,
    });
  } else {
    out.push({ depth, contract: "(contract creation)", function: "create", args: [] });
  }
  for (const s of inv.subInvocations) walkContexts(s, depth + 1, out);
}

/** The calls this entry authorizes, in the tree order the account sees them. */
export function summarizeContexts(entry: xdr.SorobanAuthorizationEntry): ContextSummary[] {
  const out: ContextSummary[] = [];
  walkContexts(entry.rootInvocation, 0, out);
  return out;
}

const b64 = (v: { toXDR(): Uint8Array }): string => toBase64(v.toXDR());

export function parseAccountEntry(p: SmartProposal): xdr.SorobanAuthorizationEntry {
  return xdr.SorobanAuthorizationEntry.fromXDR(fromBase64(p.accountEntry));
}

export interface DraftParams {
  readonly account: string;
  readonly call: SmartCall;
  /** One id for every context, or one per context in tree order. */
  readonly ruleIds: number | readonly number[];
  readonly expiryAheadLedgers?: number;
  /** Any funded account. It only supplies the source of the recording simulation. */
  readonly sourceAccount: string;
  /** Skip the ledger lookup when the caller already knows the account code. */
  readonly wasmHash?: string;
  /** The treasury's batch payout contracts, so a batch error code is named for what it is. */
  readonly batchContracts?: readonly string[];
}

export interface DraftResult {
  readonly proposal: SmartProposal;
  /** Recording-mode figures: good for a rough cost, never for submission. */
  readonly estimate: { readonly minResourceFee: string; readonly contexts: number };
  /** Transfers the simulation's events confirmed against the decode. */
  readonly reconciled?: number;
  /** The balance layer: tokens whose balance changes were compared, and tokens checked by events only. */
  readonly balances?: {
    readonly checked: readonly string[];
    readonly eventsOnly: readonly string[];
    readonly unavailable: boolean;
  };
}

/**
 * Build a proposal from a recording-mode simulation. The recording result is used
 * to learn the authorization tree and nothing else: nothing built here can be
 * submitted, because resources are only valid after an enforcing simulation with
 * all signatures attached (see prepareExecution).
 */
export async function draftSmartProposal(
  server: rpc.Server,
  network: NetworkConfig,
  params: DraftParams,
): Promise<DraftResult> {
  const wasmHash = params.wasmHash ?? (await fetchContractWasmHash(server, params.account));
  requireSupportedWasm(wasmHash);
  const ahead = params.expiryAheadLedgers ?? DEFAULT_EXPIRY_AHEAD_LEDGERS;
  if (!Number.isInteger(ahead) || ahead < 1 || ahead > MAX_EXPIRY_AHEAD_LEDGERS) {
    throw new Error(`The expiry must be between 1 and ${MAX_EXPIRY_AHEAD_LEDGERS} ledgers ahead`);
  }
  const source = await freshAccount(server, params.sourceAccount);
  const tx = new TransactionBuilder(source, {
    fee: "1000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: params.call.contract,
        function: params.call.function,
        args: [...params.call.args],
      }),
    )
    .setTimeout(120)
    .build();
  const sim = await server.simulateTransaction(tx, undefined, "record", true);
  if ("error" in sim) {
    const why = explainError(contractErrorFromEvents(sim.events) ?? sim.error, {
      batchContracts: params.batchContracts ?? [],
      accounts: [params.account],
    });
    throw new Error(`The call cannot be simulated: ${why.message}`);
  }
  const archived = archivedReadError(sim, "This call", params.account);
  if (archived) throw archived;
  const mine = (sim.result?.auth ?? []).filter((e) => {
    const c = addressCredentials(e);
    return c !== undefined && Address.fromScAddress(c.address).toString() === params.account;
  });
  if (mine.length !== 1 || mine[0] === undefined) {
    throw new Error(`Expected one authorization entry for the account, found ${mine.length}`);
  }
  const latest = (await server.getLatestLedger()).sequence;
  const expiryLedger = latest + ahead;
  const entry = rebuildEntry(mine[0], { expiryLedger });
  const contexts = countContexts(entry.rootInvocation);
  const ruleIds =
    typeof params.ruleIds === "number"
      ? Array<number>(contexts).fill(params.ruleIds)
      : [...params.ruleIds];
  if (ruleIds.length !== contexts) {
    throw new Error(
      `The call has ${contexts} authorization contexts but ${ruleIds.length} rule ids were given`,
    );
  }
  const proposal = assembleProposal({
    network,
    account: params.account,
    wasmHash,
    call: params.call,
    entry,
    ruleIds,
  });
  // The recording simulation ran the token's code: its transfer events must equal the decode, line by line.
  const expected = expectedTransfers(verifySmartProposal(proposal).contexts, params.account);
  const rec = reconcileTransfers(
    expected,
    transferEventsOf(sim.events as unknown as readonly EventLike[]),
    params.account,
  );
  if (!rec.ok) throw new ReconciliationFailed("draft", rec.mismatches);
  // The same simulation also changed balances: for Stellar Asset Contracts they must equal the decode too.
  const bal = await checkSimulatedBalances(
    server,
    network.passphrase,
    sim,
    expected,
    params.account,
  );
  if (!bal.ok) throw new ReconciliationFailed("draft", bal.mismatches);
  return {
    proposal,
    estimate: { minResourceFee: sim.minResourceFee, contexts },
    reconciled: rec.matched,
    balances: {
      checked: bal.checked,
      eventsOnly: bal.eventsOnly,
      unavailable: bal.unavailable,
    },
  };
}

/**
 * Put a proposal together from an unsigned account entry that already carries its
 * expiry. Pure: this is the whole of what drafting does after the simulation, and
 * verifySmartProposal re-derives every field from the entry afterwards.
 */
export function assembleProposal(p: {
  readonly network: NetworkConfig;
  readonly account: string;
  readonly wasmHash: string;
  readonly call: SmartCall;
  readonly entry: xdr.SorobanAuthorizationEntry;
  readonly ruleIds: readonly number[];
}): SmartProposal {
  const expiryLedger = addressCredentials(p.entry)?.signatureExpirationLedger;
  if (expiryLedger === undefined) throw new Error("The entry has no address credentials");
  const payload = signaturePayload(p.entry, expiryLedger, p.network.passphrase);
  const scheme = requireSupportedWasm(p.wasmHash).scheme;
  const preimage = authDigestPreimage(p.account, p.ruleIds, payload);
  const digest = authDigest(scheme, p.account, p.ruleIds, payload);
  return {
    version: 1,
    network: p.network.name,
    account: p.account,
    wasmHash: p.wasmHash,
    call: {
      contract: p.call.contract,
      function: p.call.function,
      args: p.call.args.map(b64),
    },
    ruleIds: [...p.ruleIds],
    expiryLedger,
    accountEntry: b64(p.entry),
    payload: toHex(payload),
    digest: toHex(digest),
    preimage: b64(preimage),
  };
}

export interface VerifiedProposal {
  readonly proposal: SmartProposal;
  readonly digest: Uint8Array;
  readonly payload: Uint8Array;
  readonly preimage: xdr.ScVal;
  readonly entry: xdr.SorobanAuthorizationEntry;
  readonly contexts: readonly ContextSummary[];
}

/**
 * Re-derive everything from the stored entry, in the verifier's own process, and
 * refuse the proposal if anything differs from what it claims. Signers call this
 * before signing; the pool calls it before accepting a proposal.
 */
export function verifySmartProposal(p: SmartProposal): VerifiedProposal {
  if (p.version !== 1) throw new Error(`Unknown proposal version ${String(p.version)}`);
  const network = networkByName(p.network);
  const mapped = requireSupportedWasm(p.wasmHash);
  const entry = parseAccountEntry(p);
  const cred = addressCredentials(entry);
  if (!cred) throw new Error("The proposal entry does not use address credentials");
  if (Address.fromScAddress(cred.address).toString() !== p.account) {
    throw new Error("The proposal entry is for a different account");
  }
  if (cred.signatureExpirationLedger !== p.expiryLedger) {
    throw new Error("The expiry of the entry differs from the one the proposal states");
  }
  const contexts = summarizeContexts(entry);
  if (contexts.length !== p.ruleIds.length) {
    throw new Error(
      `The call has ${contexts.length} authorization contexts but ${p.ruleIds.length} rule ids`,
    );
  }
  const root = contexts[0];
  if (
    !root ||
    root.contract !== p.call.contract ||
    root.function !== p.call.function ||
    root.args.length !== p.call.args.length ||
    root.args.some((a, i) => b64(a) !== p.call.args[i])
  ) {
    throw new Error("The stated call differs from what the entry authorizes");
  }
  const payload = signaturePayload(entry, p.expiryLedger, network.passphrase);
  const preimage = authDigestPreimage(p.account, p.ruleIds, payload);
  const digest = authDigest(mapped.scheme, p.account, p.ruleIds, payload);
  if (toHex(payload) !== p.payload)
    throw new Error("The signature payload does not match the entry");
  if (toHex(digest) !== p.digest) throw new Error("The digest does not match the entry");
  if (b64(preimage) !== p.preimage) throw new Error("The digest preimage does not match the entry");
  return { proposal: p, digest, payload, preimage, entry, contexts };
}

/** Short, comparable fingerprint of a digest for reading aloud or comparing between devices. */
export function digestFingerprint(digestHex: string): string {
  return (digestHex.slice(0, 16).match(/.{4}/g) ?? []).join(" ");
}
