import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Address,
  Keypair,
  Operation,
  StrKey,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { signEd25519 } from "../accounts/approvals.js";
import { spendingLimitParams } from "../accounts/deploy.js";
import { checkPayoutFits, type Headroom } from "../accounts/headroom.js";
import { assembleProposal, type SmartCall, type SmartProposal } from "../accounts/proposal.js";
import { PINNED_TESTNET_CONTRACTS } from "../accounts/registry.js";
import type { RuleView } from "../accounts/rules.js";
import { ed25519Signer, type SignerRef } from "../accounts/signers.js";
import { attentionOf, needsAttention, renderAttention } from "../attention/attention.js";
import { toHex } from "../bytes.js";
import { TransactionUnknown } from "../chain.js";
import { addClassicSigner, removeClassicSigner } from "../classic/operations.js";
import { signClassic } from "../classic/proposal.js";
import { TESTNET } from "../network.js";
import { heldReasons, renderView } from "../render/proposal.js";
import { address, i128, sym, u32, vec } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { canonicalJson } from "./canonical.js";
import { createClassicPayout, createClassicProposal } from "./create.js";
import {
  applyRevalidation,
  beginChunk,
  cancelProposal,
  markConsumed,
  nextChunk,
  openProposal,
  releaseChunk,
  settleChunk,
  TransitionRefused,
} from "./lifecycle.js";
import {
  type ApprovalData,
  addApprovalSession,
  chunksExecuted,
  newProposal,
  type Proposal,
  parseProposal,
  proposalId,
  serializeProposal,
  verifyApprovals,
  verifyProposal,
} from "./model.js";
import { finishSmartExecution } from "./paste.js";
import { type ClassicState, revalidateProposal, type SmartState } from "./revalidate.js";
import { SMART_SLACK_SECONDS, sendSmartChunk } from "./run.js";
import { checkSpending, spendingRefusals } from "./spending.js";
import { inspectProposal } from "./view.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));
const BATCH = StrKey.encodeContract(raw(3));
const NOW = 1_800_000_000;

function chunkFor(
  nonce: number,
  stroops: bigint,
  ruleId = 0,
  expiry = 6_000_000,
  callOver?: SmartCall,
  /** Calls nested under the first one, each approved under its own rule: `ruleIds` lists the root's rule first. */
  nested: { calls: SmartCall[]; ruleIds: number[] } = { calls: [], ruleIds: [] },
): SmartProposal {
  const call: SmartCall = callOver ?? {
    contract: C.nativeAsset,
    function: "transfer",
    args: [address(ACCOUNT), address(PAYEE), i128(stroops)],
  };
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString(String(nonce)),
        signatureExpirationLedger: expiry,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(call.contract).toScAddress(),
          functionName: call.function,
          args: [...call.args],
        }),
      ),
      subInvocations: nested.calls.map(
        (c) =>
          new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: new Address(c.contract).toScAddress(),
                functionName: c.function,
                args: [...c.args],
              }),
            ),
            subInvocations: [],
          }),
      ),
    }),
  });
  return assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry,
    ruleIds: [ruleId, ...nested.ruleIds],
  });
}

const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const signerOf = (k: Keypair): SignerRef => ed25519Signer(C.ed25519Verifier, k.rawPublicKey());
const idOf = (k: Keypair): string =>
  `external:${C.ed25519Verifier}:${Buffer.from(k.rawPublicKey()).toString("hex")}`;

/** Rule 0 of the treasury with the given signers (registry ids start at `firstId`). */
function rule(signers: readonly Keypair[], firstId = 0, threshold = 2): RuleView {
  return {
    id: 0,
    name: "multisig",
    scope: { kind: "default" },
    validUntil: null,
    signers: signers.map(signerOf),
    signerIds: signers.map((_, i) => firstId + i),
    policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold }],
  };
}

const state = (rules: RuleView[], over: Partial<SmartState> = {}): SmartState => ({
  ledger: 5_000_000,
  wasmHash: C.accountWasmHash,
  rules,
  ...over,
});

const session = (p: Proposal, k: Keypair): { signer: string; approvals: ApprovalData[] } => ({
  signer: idOf(k),
  approvals: p.chunks.map((c) => ({
    scheme: "smart" as const,
    approval: signEd25519(c.signable as SmartProposal, k, C.ed25519Verifier),
  })),
});

async function smartProposal(chunks = 2): Promise<Proposal> {
  const made = newProposal({
    kind: "smart",
    network: "testnet",
    creator: PAYEE,
    createdAt: NOW,
    chunks: Array.from({ length: chunks }, (_, i) =>
      chunkFor(100 + i, 10_000_000n * BigInt(i + 1)),
    ),
    label: "June payouts",
  });
  return openProposal(made, NOW);
}

test("the id is deterministic and covers the label and every chunk, and tampering is refused", async () => {
  const a = await smartProposal();
  const same = newProposal({
    kind: "smart",
    network: "testnet",
    creator: PAYEE,
    createdAt: NOW,
    chunks: a.chunks.map((c) => c.signable),
    label: "June payouts",
  });
  assert.equal(a.id, same.id);
  const relabelled = newProposal({
    kind: "smart",
    network: "testnet",
    creator: PAYEE,
    createdAt: NOW,
    chunks: a.chunks.map((c) => c.signable),
    label: "another label",
  });
  assert.notEqual(a.id, relabelled.id, "a relay cannot rename a proposal");
  assert.throws(() => verifyProposal({ ...a, label: "Payroll" }), /id does not match/);
  assert.match(a.id, /^[0-9a-f]{64}$/);
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: [3, undefined] } }),
    '{"a":{"c":[3,null],"d":2},"b":1}',
  );
  assert.throws(() => canonicalJson({ x: 1.5 }), /whole numbers/);
  const text = serializeProposal(a);
  assert.equal(parseProposal(text).id, a.id);
  assert.equal(serializeProposal(parseProposal(text)), text, "round trip is byte for byte");
  const forged = JSON.parse(text) as Proposal;
  const mutated = { ...forged, creator: StrKey.encodeEd25519PublicKey(raw(5)) };
  assert.throws(() => verifyProposal(mutated), /id does not match/);
  const secret = { ...forged, label: Keypair.random().secret() };
  assert.throws(() => verifyProposal(secret), /secret key/);
  const digest = (a.chunks[0] as { signable: SmartProposal }).signable.digest;
  const swapped = JSON.parse(text.replace(digest, "00".repeat(32))) as Proposal;
  assert.throws(() => verifyProposal(swapped));
});

test("one approval session covers every chunk and nothing less", async () => {
  const p = await smartProposal(3);
  const full = await addApprovalSession(p, session(p, keys[0] as Keypair), {
    now: NOW,
    ledger: 5_000_000,
    rules: [rule(keys)],
  });
  assert.equal(full.approvals.length, 3);
  assert.deepEqual(full.approvals[0]?.seenSignerIds, { "0": 0 });
  verifyProposal(full);
  const half = session(p, keys[1] as Keypair);
  await assert.rejects(
    addApprovalSession(p, { ...half, approvals: half.approvals.slice(0, 2) }, { now: NOW }),
    /lists one entry for each/,
  );
  await assert.rejects(
    addApprovalSession(full, session(p, keys[0] as Keypair), { now: NOW }),
    /already approved/,
  );
  const mixed = session(p, keys[1] as Keypair);
  const other = session(p, keys[2] as Keypair);
  await assert.rejects(
    addApprovalSession(
      p,
      {
        signer: mixed.signer,
        approvals: [
          mixed.approvals[0] as ApprovalData,
          other.approvals[1] as ApprovalData,
          mixed.approvals[2] as ApprovalData,
        ],
      },
      { now: NOW },
    ),
    /one signer throughout/,
  );
  const draft = newProposal({
    kind: "smart",
    network: "testnet",
    creator: PAYEE,
    createdAt: NOW,
    chunks: p.chunks.map((c) => c.signable),
  });
  await assert.rejects(
    addApprovalSession(draft, session(draft, keys[0] as Keypair), { now: NOW }),
    /Open the proposal/,
  );
  // A signature made for another chunk is refused: the session is checked chunk by chunk.
  const swapped = {
    signer: mixed.signer,
    approvals: [mixed.approvals[1], mixed.approvals[0], mixed.approvals[2]] as ApprovalData[],
  };
  await assert.rejects(addApprovalSession(p, swapped, { now: NOW }), /does not match the digest/);
});

test("revalidation: a removed signer stops counting and a re-added one counts again, flagged as revived", async () => {
  let p = await smartProposal(2);
  const [a, b, c] = keys as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, session(p, c), { now: NOW, rules: [rule([a, b, c])] });
  // With C alone the proposal is not ready.
  let rv = revalidateProposal(p, state([rule([a, b, c])]));
  assert.equal(rv.ready, false);
  assert.equal(rv.chunks[0]?.rules[0]?.counted, 1);
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  rv = revalidateProposal(p, state([rule([a, b, c])]));
  assert.equal(rv.ready, true);
  p = applyRevalidation(p, rv, NOW);
  assert.equal(p.status, "ready");
  // Governance removes C: the approval no longer counts, and it must be left out of execution.
  const removed = state([rule([a, b], 0)]);
  rv = revalidateProposal(p, removed);
  const standingC = rv.chunks[0]?.approvals.find((x) => x.signer === idOf(c));
  assert.equal(standingC?.counts, false);
  assert.equal(standingC?.code, "signer-removed");
  assert.match(standingC?.message ?? "", /left out of the execution/);
  assert.equal(rv.chunks[0]?.usable.length, 1);
  assert.equal(rv.ready, false);
  p = applyRevalidation(p, rv, NOW + 1);
  assert.equal(p.status, "collecting");
  assert.ok(p.approvals.some((x) => x.signer === idOf(c) && x.lapsedAt === 5_000_000));
  // C is added back (a new registry id): the old signature counts again and says so.
  const back = state([
    rule([a, b, c], 0).signers.length === 3
      ? { ...rule([a, b, c]), signerIds: [0, 1, 7] }
      : rule([a, b, c]),
  ]);
  rv = revalidateProposal(p, back);
  const again = rv.chunks[0]?.approvals.find((x) => x.signer === idOf(c));
  assert.equal(again?.counts, true);
  assert.equal(again?.revived, true);
  assert.match(again?.message ?? "", /Counts again/);
  assert.ok(rv.findings.some((f) => f.code === "approval-revived"));
  assert.equal(rv.ready, true);
  p = applyRevalidation(p, rv, NOW + 2);
  assert.equal(p.status, "ready");
  // Even without a recorded lapse, a changed registry id shows the revival.
  const fresh = await addApprovalSession(
    await smartProposal(1),
    session(await smartProposal(1), c),
    { now: NOW, rules: [rule([a, b, c])] },
  );
  const rv2 = revalidateProposal(fresh, state([{ ...rule([a, b, c]), signerIds: [0, 1, 9] }]));
  assert.equal(rv2.chunks[0]?.approvals[0]?.revived, true);
  const rv3 = revalidateProposal(fresh, state([rule([a, b, c])]));
  assert.equal(rv3.chunks[0]?.approvals[0]?.revived, false);
});

test("revalidation counts each rule's own signers: a signer in only one of the rules a chunk uses still counts there", async () => {
  const [a, b, c] = keys as [Keypair, Keypair, Keypair];
  // A batch rule (a, b) approves the root call and a payout rule (a, b, c) the transfer inside it.
  // The network refuses only a signer who is in none of the rules; each rule counts its own signers.
  const batchRule: RuleView = {
    ...rule([a, b], 0, 2),
    id: 3,
    name: "batch",
    scope: { kind: "call", contract: BATCH },
  };
  const payRule: RuleView = {
    ...rule([a, b, c], 0, 3),
    id: 1,
    name: "payout",
    scope: { kind: "call", contract: C.nativeAsset },
  };
  const root: SmartCall = { contract: BATCH, function: "batch_transfer", args: [] };
  const transfer: SmartCall = {
    contract: C.nativeAsset,
    function: "transfer",
    args: [address(ACCOUNT), address(PAYEE), i128(10_000_000n)],
  };
  let p = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: [chunkFor(300, 0n, 3, 6_000_000, root, { calls: [transfer], ruleIds: [1] })],
    }),
    NOW,
  );
  for (const k of [a, b, c]) p = await addApprovalSession(p, session(p, k), { now: NOW });
  const rv = revalidateProposal(p, state([batchRule, payRule]));
  const standing = rv.chunks[0]?.approvals.find((x) => x.signer === idOf(c));
  assert.equal(standing?.counts, true, standing?.message);
  assert.equal(rv.chunks[0]?.usable.length, 3);
  const counted = Object.fromEntries((rv.chunks[0]?.rules ?? []).map((r) => [r.ruleId, r.counted]));
  assert.deepEqual(counted, { 3: 2, 1: 3 });
  assert.equal(rv.ready, true);
  // A signer who is in neither rule is still left out.
  const outsider = Keypair.random();
  const second = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: [chunkFor(301, 0n, 3, 6_000_000, root, { calls: [transfer], ruleIds: [1] })],
    }),
    NOW,
  );
  const other = await addApprovalSession(second, session(second, outsider), { now: NOW });
  const left = revalidateProposal(other, state([batchRule, payRule]));
  assert.equal(left.chunks[0]?.approvals[0]?.code, "signer-removed");
  assert.equal(left.chunks[0]?.usable.length, 0);
});

test("revalidation: rule changes, replaced code, expiry and scope invalidate", async () => {
  let p = await smartProposal(1);
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  const base = revalidateProposal(p, state([rule(keys)]));
  assert.equal(base.ready, true);
  assert.equal(base.invalid, false);
  const gone = revalidateProposal(p, state([{ ...rule(keys), id: 5 }]));
  assert.equal(gone.invalid, true);
  assert.ok(gone.chunks[0]?.findings.some((f) => f.code === "rule-removed"));
  const upgraded = revalidateProposal(p, state([rule(keys)], { wasmHash: "ab".repeat(32) }));
  assert.equal(upgraded.invalid, true);
  assert.ok(upgraded.chunks[0]?.findings.some((f) => f.code === "code-replaced"));
  const narrowed = revalidateProposal(
    p,
    state([{ ...rule(keys), scope: { kind: "call", contract: StrKey.encodeContract(raw(4)) } }]),
  );
  assert.equal(narrowed.invalid, true);
  assert.ok(narrowed.chunks[0]?.findings.some((f) => f.code === "rule-scope-changed"));
  const covers = revalidateProposal(
    p,
    state([{ ...rule(keys), scope: { kind: "call", contract: C.nativeAsset } }]),
  );
  assert.equal(covers.ready, true);
  const lapsedRule = revalidateProposal(p, state([{ ...rule(keys), validUntil: 4_000_000 }]));
  assert.ok(lapsedRule.chunks[0]?.findings.some((f) => f.code === "rule-expired"));
  const late = revalidateProposal(p, state([rule(keys)], { ledger: 6_000_000 }));
  assert.equal(late.expired, true);
  assert.equal(applyRevalidation(p, late, NOW).status, "expired");
  assert.equal(applyRevalidation(p, gone, NOW).status, "invalidated");
});

test("revalidation holds a payout that would pass the spending limit and the check refuses it up front", async () => {
  let p = await smartProposal(2);
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  const limited: RuleView = {
    ...rule(keys),
    policies: [
      ...rule(keys).policies,
      {
        address: C.spendingLimitPolicy,
        kind: "spending-limit",
        limit: 50_000_000n,
        periodLedgers: 17_280,
      },
    ],
  };
  const room = (remaining: bigint): Headroom => ({
    limit: 50_000_000n,
    periodLedgers: 17_280,
    spent: 50_000_000n - remaining,
    remaining,
    ledger: 5_000_000,
    releases: [],
    source: "policy-history",
  });
  const ok = revalidateProposal(p, state([limited], { headroom: { 0: room(50_000_000n) } }));
  assert.equal(ok.ready, true);
  const tight = revalidateProposal(p, state([limited], { headroom: { 0: room(20_000_000n) } }));
  assert.equal(tight.held, true);
  assert.equal(tight.ready, false);
  assert.equal(tight.invalid, false);
  assert.ok(tight.findings.some((f) => f.code === "exceeds-spending-limit"));
  assert.equal(applyRevalidation(p, tight, NOW).status, p.status);
  const total = 30_000_000n;
  const check = checkSpending(
    p.chunks.map((c) => c.signable as SmartProposal),
    [limited],
    { 0: room(20_000_000n) },
    { [C.nativeAsset]: { symbol: "XLM", decimals: 7 } },
  );
  assert.equal(check.ok, false);
  assert.equal(check.records[0]?.total, total.toString());
  assert.match(check.problems[0]?.fit.message ?? "", /only 2 XLM/);
});

test("a payout that fits only later is refused by default and drafted only with the explicit option", () => {
  const room: Headroom = {
    limit: 100n,
    spent: 60n,
    remaining: 40n,
    periodLedgers: 1000,
    ledger: 1000,
    releases: [{ ledger: 1900, amount: 60n }],
    source: "policy-history",
  };
  const later = [{ ruleId: 0, fit: checkPayoutFits(room, 70n, { symbol: "XLM" }) }];
  assert.equal(later[0]?.fit.fitsFromLedger, 1900);
  // The approvals outlast the wait: refused by default, with the numbers and the ledger.
  const refused = spendingRefusals(later, 2500, false);
  assert.equal(refused.length, 1);
  assert.match(refused[0] ?? "", /only 40 XLM of the 100 XLM limit is free right now/);
  assert.match(refused[0] ?? "", /fit at ledger 1900, before the approvals expire at ledger 2500/);
  assert.match(refused[0] ?? "", /allowFitsLater/);
  // The explicit option lets it through.
  assert.deepEqual(spendingRefusals(later, 2500, true), []);
  // The approvals lapse before the room is back: refused either way, without the option's advice.
  for (const allow of [false, true]) {
    const early = spendingRefusals(later, 1500, allow);
    assert.equal(early.length, 1);
    assert.doesNotMatch(early[0] ?? "", /allowFitsLater/);
  }
  // More than the whole limit never fits.
  const never = [{ ruleId: 0, fit: checkPayoutFits(room, 101n) }];
  assert.equal(spendingRefusals(never, 9_999_999, true).length, 1);
});

test("lifecycle: chunks run in order, never twice, and a partial run stays partial", async () => {
  let p = await smartProposal(3);
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  p = applyRevalidation(p, revalidateProposal(p, state([rule(keys)])), NOW);
  assert.equal(p.status, "ready");
  assert.throws(
    () => beginChunk(p, 1, { txHash: "aa", at: NOW, validUntil: NOW + 130 }),
    /in order/,
  );
  p = beginChunk(p, 0, { txHash: "aa", at: NOW, validUntil: NOW + 130 });
  assert.equal(p.status, "executing");
  assert.equal(p.chunks[0]?.state, "submitted");
  assert.throws(
    () => beginChunk(p, 0, { txHash: "bb", at: NOW, validUntil: NOW + 130 }),
    TransitionRefused,
  );
  assert.throws(() => releaseChunk(p, 0, NOW + 5), /could still land/);
  p = settleChunk(p, 0, { ok: true, txHash: "aa", ledger: 10 }, NOW);
  assert.equal(p.status, "executing");
  assert.equal(p.chunks[0]?.state, "executed");
  // Chunk 1 is refused by the chain: executed money stays executed, the proposal is partial.
  p = beginChunk(p, 1, { txHash: "cc", at: NOW + 6, validUntil: NOW + 136 });
  p = settleChunk(p, 1, { ok: false, reason: "refused", txHash: "cc" }, NOW + 7);
  assert.equal(p.status, "partially-executed");
  assert.equal(p.chunks[1]?.failure, "refused");
  assert.throws(() => cancelProposal(p, "no", NOW), /already paid/);
  assert.throws(() => settleChunk(p, 0, { ok: false, reason: "again" }, NOW), TransitionRefused);
  // It cannot be expired or invalidated, and an executed chunk is never begun again.
  assert.throws(
    () => beginChunk(p, 0, { txHash: "dd", at: NOW, validUntil: NOW }),
    TransitionRefused,
  );
  const rvExpired = revalidateProposal(p, state([rule(keys)], { ledger: 6_000_000 }));
  assert.equal(applyRevalidation(p, rvExpired, NOW).status, "partially-executed");
  // Resume: the failed chunk is retried and the rest follows.
  p = beginChunk(p, 1, { txHash: "ee", at: NOW + 20, validUntil: NOW + 150 });
  assert.equal(p.status, "executing");
  p = settleChunk(p, 1, { ok: true, txHash: "ee", ledger: 12 }, NOW + 21);
  p = beginChunk(p, 2, { txHash: "ff", at: NOW + 22, validUntil: NOW + 152 });
  p = settleChunk(p, 2, { ok: true, txHash: "ff", ledger: 13 }, NOW + 23);
  assert.equal(p.status, "executed");
  assert.equal(p.history.at(-1)?.to, "executed");
  assert.throws(() => openProposal(p, NOW), TransitionRefused);
  verifyProposal(p);
});

test("a chunk that failed or was released is never final: the proposal goes back to ready and can be retried", async () => {
  let p = await smartProposal(2);
  const draft = newProposal({
    kind: "smart",
    network: "testnet",
    creator: PAYEE,
    createdAt: NOW,
    chunks: p.chunks.map((c) => c.signable),
  });
  assert.throws(() => beginChunk(draft, 0, { txHash: "aa", at: NOW, validUntil: NOW }), /draft/);
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  p = applyRevalidation(p, revalidateProposal(p, state([rule(keys)])), NOW);
  p = beginChunk(p, 0, { txHash: "aa", at: NOW, validUntil: NOW + 130 });
  p = settleChunk(p, 0, { ok: false, reason: "contract error", txHash: "aa" }, NOW + 1);
  assert.equal(p.status, "ready", "a failure is not terminal");
  assert.equal(p.chunks[0]?.state, "failed");
  assert.equal(p.chunks[0]?.failure, "contract error");
  // Retried, and a later success is recorded: failed to executed is allowed.
  p = beginChunk(p, 0, { txHash: "bb", at: NOW + 2, validUntil: NOW + 132 });
  p = settleChunk(p, 0, { ok: true, txHash: "bb", ledger: 20 }, NOW + 3);
  assert.equal(p.chunks[0]?.state, "executed");
  assert.equal(p.chunks[0]?.failure, undefined);
  // A chunk that never reached the network can be released and sent again.
  let q = await smartProposal(1);
  q = await addApprovalSession(q, session(q, a), { now: NOW });
  q = await addApprovalSession(q, session(q, b), { now: NOW });
  q = applyRevalidation(q, revalidateProposal(q, state([rule(keys)])), NOW);
  q = beginChunk(q, 0, { txHash: "aa", at: NOW, validUntil: NOW + 130 });
  q = releaseChunk(q, 0, NOW + 1, true);
  assert.equal(q.chunks[0]?.state, "pending");
  assert.equal(q.chunks[0]?.txHash, undefined);
  q = beginChunk(q, 0, { txHash: "bb", at: NOW + 2, validUntil: NOW + 132 });
  assert.equal(q.chunks[0]?.txHash, "bb");
});

test("releasing a chunk with nothing executed returns the proposal to ready, so expiry applies again", async () => {
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  let q = await smartProposal(1);
  q = await addApprovalSession(q, session(q, a), { now: NOW });
  q = await addApprovalSession(q, session(q, b), { now: NOW });
  q = applyRevalidation(q, revalidateProposal(q, state([rule(keys)])), NOW);
  q = beginChunk(q, 0, { txHash: "aa", at: NOW, validUntil: NOW + 130 });
  q = releaseChunk(q, 0, NOW + 1, true);
  assert.equal(q.status, "ready");
  const expired = revalidateProposal(q, state([rule(keys)], { ledger: 6_000_000 }));
  assert.equal(applyRevalidation(q, expired, NOW + 2).status, "expired");
});

test("a used authorization with no verified transaction is consumed: not paid, not sendable, and resolved by a verified hash", async () => {
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  let q = await smartProposal(2);
  q = await addApprovalSession(q, session(q, a), { now: NOW });
  q = await addApprovalSession(q, session(q, b), { now: NOW });
  q = applyRevalidation(q, revalidateProposal(q, state([rule(keys)])), NOW);
  q = markConsumed(q, 0, NOW + 1);
  assert.equal(q.chunks[0]?.state, "consumed");
  assert.equal(chunksExecuted(q), 0, "never shown as paid");
  assert.equal(nextChunk(q), undefined, "no further attempt at it, and none after it");
  assert.throws(
    () => beginChunk(q, 0, { txHash: "zz", at: NOW, validUntil: NOW }),
    TransitionRefused,
  );
  // Expiry cannot bury it while its outcome is unknown.
  const late = revalidateProposal(q, state([rule(keys)], { ledger: 6_000_000 }));
  assert.equal(applyRevalidation(q, late, NOW + 2).status, "executing");
  q = settleChunk(q, 0, { ok: true, txHash: "aa", ledger: 30 }, NOW + 3);
  assert.equal(q.chunks[0]?.state, "executed");
  assert.equal(nextChunk(q)?.index, 1);
});

test("a verified execution is recorded even when the proposal was cancelled or had expired: the chain is the truth", async () => {
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  let q = await smartProposal(1);
  q = await addApprovalSession(q, session(q, a), { now: NOW });
  q = await addApprovalSession(q, session(q, b), { now: NOW });
  const cancelled = cancelProposal(q, "typo", NOW + 1);
  assert.equal(cancelled.status, "invalidated");
  const recorded = settleChunk(cancelled, 0, { ok: true, txHash: "aa", ledger: 40 }, NOW + 2);
  assert.equal(recorded.status, "executed");
});

// ---------------------------------------------------------------- classic

const treasury = Keypair.random();
const signers = [Keypair.random(), Keypair.random(), Keypair.random()];

function classicState(seq: string, members: readonly Keypair[], medium = 2): ClassicState {
  return {
    now: NOW + 100,
    account: {
      id: treasury.publicKey(),
      sequence: seq,
      signers: members.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      thresholds: { low: 1, medium, high: 2 },
    },
  };
}

function classicProposal(): Proposal {
  const p = createClassicPayout({
    account: treasury.publicKey(),
    creator: signers[0]?.publicKey() ?? "",
    accountSequence: "100",
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: NOW,
    lines: Array.from({ length: 250 }, (_, i) => ({ to: PAYEE, amount: `${i + 1}.5` })),
  });
  return openProposal(p, NOW);
}

const classicSession = (
  p: Proposal,
  k: Keypair,
): { signer: string; approvals: ApprovalData[] } => ({
  signer: k.publicKey(),
  approvals: p.chunks.map((c) => ({
    scheme: "classic" as const,
    signature: signClassic(c.signable as never, k),
  })),
});

test("a classic payout of 250 is three chunks on consecutive sequence numbers", () => {
  const p = classicProposal();
  assert.equal(p.chunks.length, 3);
  assert.deepEqual(
    p.chunks.map((c) => (c.signable as { sequence: string }).sequence),
    ["101", "102", "103"],
  );
  assert.equal(p.expiry.unit, "time");
  verifyProposal(p);
  assert.equal(parseProposal(serializeProposal(p)).id, p.id);
});

test("classic revalidation: sequence moves, removed and re-added signers, thresholds", async () => {
  let p = classicProposal();
  const [a, b] = signers as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, classicSession(p, a), { now: NOW });
  let rv = revalidateProposal(p, classicState("100", signers));
  assert.equal(rv.ready, false, "weight 1 of 2");
  p = await addApprovalSession(p, classicSession(p, b), { now: NOW });
  rv = revalidateProposal(p, classicState("100", signers));
  assert.equal(rv.ready, true);
  assert.equal(rv.chunks[1]?.waitingForEarlier, true);
  p = applyRevalidation(p, rv, NOW);
  assert.equal(p.status, "ready");
  // B is removed from the account: its signatures stop counting; then B returns.
  const without = revalidateProposal(p, classicState("100", [a, signers[2] as Keypair]));
  assert.equal(
    without.chunks[0]?.approvals.find((x) => x.signer === b.publicKey())?.code,
    "signer-removed",
  );
  assert.equal(without.ready, false);
  p = applyRevalidation(p, without, NOW + 1);
  assert.equal(p.status, "collecting");
  const back = revalidateProposal(p, classicState("100", signers));
  assert.equal(back.chunks[0]?.approvals.find((x) => x.signer === b.publicKey())?.revived, true);
  assert.ok(back.findings.some((f) => f.code === "approval-revived"));
  p = applyRevalidation(p, back, NOW + 2);
  assert.equal(p.status, "ready");
  // Sequence moves past the first chunk's number: the whole proposal is dead.
  const moved = revalidateProposal(p, classicState("101", signers));
  assert.equal(moved.invalid, true);
  assert.ok(moved.chunks[0]?.findings.some((f) => f.code === "sequence-moved"));
  assert.equal(applyRevalidation(p, moved, NOW).status, "invalidated");
  // After chunk 0 ran, the account sits at 101 and chunk 1 is next in line.
  let q = beginChunk(p, 0, { txHash: "aa", at: NOW, validUntil: NOW + 100 });
  q = settleChunk(q, 0, { ok: true, txHash: "aa", ledger: 1 }, NOW);
  const next = revalidateProposal(q, classicState("101", signers));
  assert.equal(next.ready, true);
  assert.equal(next.chunks[1]?.waitingForEarlier, false);
  // A raised threshold needs more weight than is there.
  const raised = revalidateProposal(p, classicState("100", signers, 3));
  assert.equal(raised.ready, false);
  // The time bound passes.
  const late = revalidateProposal(p, { ...classicState("100", signers), now: NOW + 8 * 24 * 3600 });
  assert.equal(late.expired, true);
});

test("signer changes are classic proposals the same model carries, with high threshold", () => {
  const p = createClassicProposal({
    account: treasury.publicKey(),
    creator: signers[0]?.publicKey() ?? "",
    accountSequence: "7",
    groups: [
      [
        addClassicSigner(Keypair.random().publicKey(), 1),
        removeClassicSigner(signers[2]?.publicKey() ?? ""),
      ],
    ],
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: NOW,
  });
  const view = inspectProposal(p, classicState("7", signers));
  const decode = view.chunks[0]?.decode as {
    requirement: { category: string; required: number | null };
  };
  assert.equal(decode.requirement.category, "high");
  assert.equal(decode.requirement.required, 2);
});

test("a rule whose policy cannot be counted is never shown as ready, and a rule ending at the current ledger is already too late", async () => {
  let p = await smartProposal(1);
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  const weighted = {
    ...rule(keys),
    policies: [{ address: C.thresholdPolicy, kind: "weighted-threshold" as const }],
  };
  const unknown = revalidateProposal(p, state([weighted]));
  assert.equal(unknown.ready, false, "approvals counted, but how many are needed is unknown");
  assert.equal(unknown.chunks[0]?.rules[0]?.met, false);
  assert.ok(unknown.chunks[0]?.findings.some((f) => f.code === "unknown-requirement"));
  const ending = revalidateProposal(p, state([{ ...rule(keys), validUntil: 5_000_000 }]));
  assert.equal(ending.ready, false, "it would land in the next ledger, after the rule ended");
  assert.equal(ending.held, true, "and a renewal can lift that, so it is held, not ended");
  assert.equal(ending.invalid, false);
  const later = revalidateProposal(p, state([{ ...rule(keys), validUntil: 5_000_001 }]));
  assert.equal(later.invalid, false);
});

/** Three chunks, threshold 2: A and B approved, chunk 1 ran, then B left the rule. */
async function afterFirstChunk(): Promise<{ p: Proposal; a: Keypair; b: Keypair; c: Keypair }> {
  const [a, b, c] = keys as [Keypair, Keypair, Keypair];
  let p = await smartProposal(3);
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  p = applyRevalidation(p, revalidateProposal(p, state([rule([a, b, c])])), NOW);
  assert.equal(p.status, "ready");
  p = beginChunk(p, 0, { txHash: "aa", at: NOW, validUntil: NOW + 130 });
  p = settleChunk(p, 0, { ok: true, txHash: "aa", ledger: 10 }, NOW);
  return { p, a, b, c };
}

test("an approval can be added after a chunk ran, so a signer who was offboarded can be replaced for the chunks still open", async () => {
  let { p, a, b, c } = await afterFirstChunk();
  // B is offboarded: the rule is now A and C. The remaining chunks have one counting approval of two.
  const after = state([rule([a, c], 0)]);
  const stuck = revalidateProposal(p, after);
  assert.equal(stuck.ready, false);
  assert.equal(
    stuck.chunks[1]?.approvals.find((x) => x.signer === idOf(b))?.code,
    "signer-removed",
  );
  p = applyRevalidation(p, stuck, NOW + 1);
  assert.equal(p.status, "partially-executed");
  // C approves the open chunks only: no signature is needed for the chunk that ran.
  const full = session(p, c);
  const openOnly = {
    signer: full.signer,
    approvals: [null, full.approvals[1] as ApprovalData, full.approvals[2] as ApprovalData],
  };
  p = await addApprovalSession(p, openOnly, { now: NOW + 2 });
  assert.deepEqual(
    p.approvals.filter((x) => x.signer === idOf(c)).map((x) => x.chunk),
    [1, 2],
  );
  verifyProposal(p);
  await verifyApprovals(p);
  const rv = revalidateProposal(p, after);
  assert.equal(rv.ready, true, "A and C meet the threshold on both remaining chunks");
  assert.equal(rv.chunks[0]?.executed, true);
  assert.equal(applyRevalidation(p, rv, NOW + 3).status, "partially-executed");
  // The remaining chunks can still run, in order.
  assert.equal(nextChunk(p)?.index, 1);
});

test("a session after a chunk ran may sign every chunk (the executed one is ignored), but must cover the open ones", async () => {
  const { p, c } = await afterFirstChunk();
  const everything = await addApprovalSession(p, session(p, c), { now: NOW });
  assert.equal(everything.approvals.filter((x) => x.signer === idOf(c)).length, 2);
  const full = session(p, c);
  await assert.rejects(
    addApprovalSession(
      p,
      { signer: full.signer, approvals: [null, full.approvals[1], null] as never },
      { now: NOW },
    ),
    /Chunk 3 has not run yet/,
  );
  // A record with a gap is not a valid session: the signer covers the last chunks or all of them.
  const gap: Proposal = {
    ...everything,
    approvals: everything.approvals.filter((x) => !(x.signer === idOf(c) && x.chunk === 1)),
  };
  assert.throws(() => verifyProposal(gap), /left out a chunk that had not run/);
});

test("a rule whose end has passed holds the proposal, and extending the rule lifts the hold", async () => {
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  let p = await smartProposal(2);
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  const ended = state([{ ...rule(keys), validUntil: 4_999_000 }]);
  const held = revalidateProposal(p, ended);
  assert.equal(held.held, true);
  assert.equal(held.invalid, false, "an ended rule does not end the proposal");
  assert.equal(held.ready, false);
  const f = held.chunks[0]?.findings.find((x) => x.code === "rule-expired");
  assert.equal(f?.permanent, false);
  assert.match(f?.message ?? "", /^Held:/);
  const view = inspectProposal(p, ended);
  assert.deepEqual(
    view.holds?.map((h) => h.code),
    ["rule-expired"],
    "the view names what holds it",
  );
  // The screen says why, in the words execute uses, and a proposal that is not held says nothing.
  const said = heldReasons(view);
  assert.equal(said.length, 1);
  assert.match(
    said[0] ?? "",
    /^Held: rule 0 ".*" expired at ledger 4999000\. The approvals are kept/,
  );
  assert.ok(renderView(view).includes(said[0] ?? "?"));
  assert.doesNotMatch(renderView(inspectProposal(p, state([rule(keys)]))), /Held:/);
  const q = applyRevalidation(p, held, NOW);
  assert.equal(q.status, "collecting", "not invalidated, and the approvals are kept");
  assert.equal(q.approvals.length, 4);
  // Renewed on chain: the next revalidation lifts the hold and the old approvals count again.
  const renewed = revalidateProposal(q, state([{ ...rule(keys), validUntil: 9_000_000 }]));
  assert.equal(renewed.ready, true);
  assert.equal(applyRevalidation(q, renewed, NOW + 1).status, "ready");
  // After a chunk ran, a held remainder is shown as stopped, and revives the same way.
  let r = applyRevalidation(p, revalidateProposal(p, state([rule(keys)])), NOW);
  r = beginChunk(r, 0, { txHash: "aa", at: NOW, validUntil: NOW + 130 });
  r = settleChunk(r, 0, { ok: true, txHash: "aa", ledger: 10 }, NOW);
  r = applyRevalidation(r, revalidateProposal(r, ended), NOW + 1);
  assert.equal(r.status, "partially-executed");
  assert.equal(r.history.at(-1)?.code, "held");
  assert.equal(
    revalidateProposal(r, state([{ ...rule(keys), validUntil: 9_000_000 }])).ready,
    true,
  );
});

test("a removed rule and replaced code stay permanent", async () => {
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  let p = await smartProposal(1);
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  const removed = revalidateProposal(p, state([]));
  assert.equal(removed.invalid, true);
  assert.equal(applyRevalidation(p, removed, NOW).status, "invalidated");
  const replaced = revalidateProposal(p, state([rule(keys)], { wasmHash: "cd".repeat(32) }));
  assert.equal(replaced.invalid, true);
  assert.equal(applyRevalidation(p, replaced, NOW).history.at(-1)?.code, "code-replaced");
});

test("the same offboarding works for a classic proposal", async () => {
  let p = classicProposal();
  const [a, b, c] = signers as [Keypair, Keypair, Keypair];
  p = await addApprovalSession(p, classicSession(p, a), { now: NOW });
  p = await addApprovalSession(p, classicSession(p, b), { now: NOW });
  p = applyRevalidation(p, revalidateProposal(p, classicState("100", signers)), NOW);
  p = beginChunk(p, 0, { txHash: "aa", at: NOW, validUntil: NOW + 100 });
  p = settleChunk(p, 0, { ok: true, txHash: "aa", ledger: 1 }, NOW);
  const withoutB = classicState("101", [a, c]);
  assert.equal(revalidateProposal(p, withoutB).ready, false);
  const full = classicSession(p, c);
  p = await addApprovalSession(
    p,
    { signer: full.signer, approvals: [null, full.approvals[1], full.approvals[2]] as never },
    { now: NOW + 2 },
  );
  assert.equal(revalidateProposal(p, withoutB).ready, true);
});

test("a classic transaction that already carries a signature is refused everywhere a proposal is read", () => {
  const p = classicProposal();
  const chunk = p.chunks[0]?.signable as { txXdr: string; networkPassphrase: string };
  const signed = TransactionBuilder.fromXDR(chunk.txXdr, chunk.networkPassphrase);
  (signed as Transaction).sign(signers[0] as Keypair);
  const forged = {
    ...p,
    chunks: p.chunks.map((c, i) =>
      i === 0 ? { ...c, signable: { ...c.signable, txXdr: signed.toXDR() } } : c,
    ),
  } as Proposal;
  assert.throws(() => verifyProposal(forged), /already carries signatures/);
  assert.throws(
    () =>
      newProposal({
        kind: "classic",
        network: "testnet",
        creator: PAYEE,
        createdAt: NOW,
        chunks: [forged.chunks[0]?.signable as never],
      }),
    /already carries signatures/,
  );
});

test("a proposal names one of the two networks, and a smart chunk is for that network", async () => {
  const p = await smartProposal(1);
  const named = (network: string): Proposal => {
    const moved = { ...p, network } as Proposal;
    return { ...moved, id: proposalId(moved) };
  };
  verifyProposal(named("testnet"));
  assert.throws(() => verifyProposal(named("../../../tmp/evil")), /Unknown network/);
  assert.throws(() => verifyProposal(named("mainnet")), /another network/);
});

test("two chunks that are the same transaction, or an approval that does not verify, are refused", async () => {
  const p = await smartProposal(2);
  const one = p.chunks[0]?.signable as SmartProposal;
  const twice = newProposal({
    kind: "smart",
    network: "testnet",
    creator: PAYEE,
    createdAt: NOW,
    chunks: [one, one],
  });
  assert.throws(() => verifyProposal(twice), /same transaction or authorization/);
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  const signed = await addApprovalSession(p, session(p, a), { now: NOW });
  await verifyApprovals(signed);
  const other = session(p, b);
  const forged: Proposal = {
    ...signed,
    approvals: signed.approvals.map((x, i) =>
      i === 0 ? { ...x, data: other.approvals[0] as ApprovalData } : x,
    ),
  };
  await assert.rejects(verifyApprovals(forged), /names a different signer|does not verify/);
});

test("the view compares the contracts a proposal names with their pinned code, using the hashes in the live state", () => {
  const add = chunkFor(8, 0n, 0, 6_000_000, {
    contract: ACCOUNT,
    function: "add_policy",
    args: [u32(0), address(C.spendingLimitPolicy), spendingLimitParams(5_0000000n, 100)],
  });
  const p = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: ACCOUNT,
      createdAt: NOW,
      chunks: [add],
    }),
    NOW,
  );
  const codes = (wasmHashes?: Record<string, string>): (string | undefined)[] =>
    inspectProposal(
      p,
      state([rule([keys[0] as Keypair, keys[1] as Keypair])], wasmHashes ? { wasmHashes } : {}),
    ).chunks[0]?.decode.warnings.map((w) => w.code) ?? [];
  const pinned = PINNED_TESTNET_CONTRACTS.find((c) => c.address === C.spendingLimitPolicy);
  assert.ok(
    !codes({ [C.spendingLimitPolicy]: pinned?.wasmHash ?? "" }).includes("pinned-contract-changed"),
  );
  assert.ok(
    codes({ [C.spendingLimitPolicy]: "ee".repeat(32) }).includes("pinned-contract-changed"),
  );
  assert.ok(codes({}).includes("pinned-contract-unchecked"));
});

test("a chunk that follows a rule change is said to be judged against the rules as they are now", () => {
  const addSigner = (nonce: number) =>
    chunkFor(nonce, 0n, 0, 6_000_000, {
      contract: ACCOUNT,
      function: "add_signer",
      args: [u32(0), vec([sym("Delegated"), address(PAYEE)])],
    });
  const open = (chunks: SmartProposal[]) =>
    openProposal(
      newProposal({ kind: "smart", network: "testnet", creator: ACCOUNT, createdAt: NOW, chunks }),
      NOW,
    );
  const live = state([rule([keys[0] as Keypair, keys[1] as Keypair])]);
  const note = (chunks: SmartProposal[]) => inspectProposal(open(chunks), live).laterChunksNote;
  assert.match(
    note([addSigner(40), chunkFor(41, 10_000_000n)]) ?? "",
    /judged against the rules as they are now/,
  );
  // Nothing follows the rule change, or the chunks only pay: nothing to say.
  assert.equal(note([addSigner(42)]), undefined);
  assert.equal(note([chunkFor(43, 10_000_000n), chunkFor(44, 10_000_000n)]), undefined);
});

test("attention names who has not approved, marks the signer asking, and says when it can run", async () => {
  const [a, b, c] = keys as [Keypair, Keypair, Keypair];
  let p = await smartProposal(1);
  p = await addApprovalSession(p, session(p, a), { now: NOW });
  const read = (proposal: Proposal, ledger: number) =>
    attentionOf({
      treasury: ACCOUNT,
      proposals: { proposals: [proposal], cut: false },
      state: state([rule(keys)], { ledger }),
      me: b.publicKey(),
      notChecked: [],
    });
  const waiting = read(p, 6_000_000 - 17_280);
  const approve = waiting.items.find((i) => i.kind === "approve");
  assert.equal(approve?.yours, true);
  assert.match(approve?.text ?? "", /1 of 2 approvals/);
  assert.ok(approve?.text.includes(b.publicKey()) && approve.text.includes(c.publicKey()));
  assert.ok(!approve?.text.includes(a.publicKey()));
  assert.ok(!waiting.items.some((i) => i.kind === "expiring"));
  const late = read(p, 5_999_000);
  assert.ok(late.items.some((i) => i.kind === "expiring"));
  p = await addApprovalSession(p, session(p, b), { now: NOW });
  assert.deepEqual(
    read(p, 5_000_000).items.map((i) => i.kind),
    ["run"],
  );
});

test("a check that could not run is never read as nothing to do", () => {
  const unread = attentionOf({ treasury: ACCOUNT, notChecked: ["rent: the RPC did not answer"] });
  assert.equal(needsAttention(unread), true);
  assert.match(renderAttention(unread), /NOT CHECKED/);
  assert.doesNotMatch(renderAttention(unread), /Nothing needs attention/);
  const clear = attentionOf({
    treasury: ACCOUNT,
    proposals: { proposals: [], cut: false },
    notChecked: [],
  });
  assert.equal(needsAttention(clear), false);
  assert.match(renderAttention(clear), /Nothing needs attention in what was checked/);
  assert.match(renderAttention(clear), /private treasury lists nothing/);
});

test("the screen shows only the ways of signing that a signer of the treasury has", async () => {
  const p = await smartProposal(1);
  const wallets = (s?: SmartState) =>
    inspectProposal(p, s).chunks[0]?.decode.walletChecks.map((w) => w.wallet);
  assert.deepEqual(wallets(state([rule(keys)])), ["key-tool"]);
  const delegated = { ...rule(keys), signers: [{ kind: "delegated" as const, address: PAYEE }] };
  assert.deepEqual(wallets(state([delegated])), ["varial", "key-tool"]);
  // With the rules unread nothing says which signers exist, so every way is shown.
  assert.deepEqual(wallets(), ["varial", "passkey", "key-tool"]);
});

test("a chunk signed in a wallet stays pending until the exported transaction's own time bound, not for the 130 seconds of one built here", async () => {
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  let q = await smartProposal(1);
  q = await addApprovalSession(q, session(q, a), { now: NOW });
  q = await addApprovalSession(q, session(q, b), { now: NOW });
  q = applyRevalidation(q, revalidateProposal(q, state([rule(keys)])), NOW);
  const planned = {
    proposal: q,
    chunk: 0,
    ready: { balances: undefined },
  } as unknown as Parameters<typeof sendSmartChunk>[0];
  const pendingUntil = async (landsUntil?: number): Promise<number | undefined> => {
    let seen: number | undefined;
    await assert.rejects(
      sendSmartChunk(
        planned,
        async (beforeSend) => {
          await beforeSend("aa".repeat(32));
          throw new TransactionUnknown("aa".repeat(32), 1, 1);
        },
        {
          now: () => NOW,
          ...(landsUntil === undefined ? {} : { landsUntil }),
          onUpdate: (p) => {
            const c = p.chunks[0];
            if (c?.state === "submitted") seen = c.validUntil;
          },
        },
      ),
      TransactionUnknown,
    );
    return seen;
  };
  assert.equal(await pendingUntil(), NOW + 130, "built and sent here: 130 seconds");
  assert.equal(
    await pendingUntil(NOW + 900 + 10),
    NOW + 910,
    "a pasted chunk lasts as long as the exported transaction can land",
  );
});

test("finishing a pasted execution records the pending window from the exported transaction's own time bound, plus the slack", async () => {
  const [a, b] = keys as [Keypair, Keypair, Keypair];
  let q = await smartProposal(1);
  q = await addApprovalSession(q, session(q, a), { now: NOW });
  q = await addApprovalSession(q, session(q, b), { now: NOW });
  q = applyRevalidation(q, revalidateProposal(q, state([rule(keys)])), NOW);
  const source = Keypair.random().publicKey();
  const validUntil = NOW + 900;
  const tx = new TransactionBuilder(new Account(source, "1"), {
    fee: "100",
    networkPassphrase: TESTNET.passphrase,
    timebounds: { minTime: 0, maxTime: validUntil },
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "100" }))
    .build();
  const hash = toHex(tx.hash());
  const prepared = {
    unsignedXdr: tx.toXDR(),
    hash,
    source,
    chunk: 0,
    validUntil,
    networkPassphrase: TESTNET.passphrase,
  } as unknown as Parameters<typeof finishSmartExecution>[1];
  let pending: number | undefined;
  await assert.rejects(
    finishSmartExecution(
      q,
      prepared,
      "signed",
      { network: TESTNET } as unknown as Parameters<typeof finishSmartExecution>[3],
      {
        now: () => NOW,
        onUpdate: (p) => {
          const c = p.chunks[0];
          if (c?.state === "submitted") pending = c.validUntil;
        },
      },
      () => NOW,
      {
        plan: async () =>
          ({ proposal: q, chunk: 0, ready: { transaction: tx } }) as unknown as Awaited<
            ReturnType<typeof import("./run.js").planSmartChunk>
          >,
        submit: async (_server, _network, _exported, _signed, beforeSend) => {
          await beforeSend?.(hash);
          throw new TransactionUnknown(hash, 1, 1);
        },
      },
    ),
    TransactionUnknown,
  );
  assert.equal(pending, validUntil + SMART_SLACK_SECONDS);
  assert.notEqual(pending, NOW + 130, "not the 130 seconds of a transaction built here");
});
