import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { signClassic } from "../classic/proposal.js";
import type { SlotChunk } from "../classic/slots.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import { TESTNET } from "../network.js";
import { createClassicPayout } from "../proposals/create.js";
import { openProposal } from "../proposals/lifecycle.js";
import { type ApprovalData, addApprovalSession, type Proposal } from "../proposals/model.js";
import type { ClassicState } from "../proposals/revalidate.js";
import {
  ClassicGovernRefused,
  classicAuthorization,
  classicGovernImpact,
  parseKeyWeight,
  planClassicGovern,
  planGovernSlot,
  signerReserveFinding,
} from "./classic.js";

const NOW = 1_800_000_000;
const treasury = Keypair.random();
const keys = Array.from({ length: 6 }, () => Keypair.random());
const g = (i: number): string => (keys[i] as Keypair).publicKey();

function account(
  members: readonly number[],
  thresholds = { low: 1, medium: 2, high: 2 },
  weights: Record<number, number> = {},
): ClassicAccountInfo {
  return {
    id: treasury.publicKey(),
    signers: members.map((i) => ({
      key: g(i),
      weight: weights[i] ?? 1,
      type: "ed25519_public_key",
    })),
    thresholds,
  };
}

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ClassicGovernRefused, String(e));
    return e.reasons.join(" | ");
  }
  assert.fail("expected a refusal");
};

test("KEY:WEIGHT is parsed and a bad one is refused in words", () => {
  assert.deepEqual(parseKeyWeight(`${g(0)}:3`), { key: g(0), weight: 3 });
  assert.throws(() => parseKeyWeight(g(0)), /KEY:WEIGHT/);
  assert.throws(() => parseKeyWeight(`${g(0)}:256`), /0 to 255/);
  assert.throws(() => parseKeyWeight(`GABC:1`), /KEY:WEIGHT/);
});

test("the request itself is checked: duplicates, strangers, ranges, no-ops, the account's own key", () => {
  const a = account([0, 1, 2]);
  assert.match(
    refusal(() => planClassicGovern(a, { addSigners: [{ key: g(0), weight: 1 }] })),
    /already a signer/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { removeSigners: [g(4)] })),
    /not a signer/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { addSigners: [{ key: g(4), weight: 256 }] })),
    /1 to 255/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { addSigners: [{ key: g(4), weight: 0 }] })),
    /use --remove-signer/,
  );
  assert.match(
    refusal(() =>
      planClassicGovern(a, { addSigners: [{ key: g(4), weight: 1 }], removeSigners: [g(4)] }),
    ),
    /named twice/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { addSigners: [{ key: treasury.publicKey(), weight: 1 }] })),
    /--master-weight/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { thresholds: { high: 300 } })),
    /0 to 255/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { thresholds: { high: 2 } })),
    /Nothing to change: the thresholds already are/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { setWeights: [{ key: g(0), weight: 1 }] })),
    /already has weight 1/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, {})),
    /Nothing to change/,
  );
});

test("several changes are one transaction: power given first, then taken, then one setOptions for thresholds", () => {
  const a = account([0, 1, 2], { low: 1, medium: 2, high: 2 });
  const plan = planClassicGovern(a, {
    addSigners: [{ key: g(3), weight: 1 }],
    removeSigners: [g(2)],
    thresholds: { medium: 3 },
  });
  assert.equal(plan.operations.length, 3);
  assert.deepEqual(
    plan.operations.map((o) => o.body.type),
    ["setOptions", "setOptions", "setOptions"],
  );
  assert.match(plan.steps[0] ?? "", /^Add signer/);
  assert.match(plan.steps[1] ?? "", /^Remove signer/);
  assert.match(plan.steps[2] ?? "", /^Change the medium threshold from 2 to 3\./);
  assert.ok(plan.orderNote?.includes("every change or none"));
  assert.equal(plan.after.signers.length, 3);
  assert.equal(plan.addedSigners, 1);
  // Thresholds and the account's own key weight share one operation.
  const merged = planClassicGovern(a, {
    thresholds: { low: 2, medium: 2, high: 2 },
    masterWeight: 1,
  });
  assert.equal(merged.operations.length, 1);
});

test("removing several signers and lowering the threshold is one transaction the current high threshold authorizes", () => {
  // Observed on testnet: every operation of a transaction is checked against the account as it was
  // when the transaction started, so a signer removed by the first operation still counts for the next.
  const a = account([0, 1, 2], { low: 1, medium: 2, high: 3 });
  const plan = planClassicGovern(a, { removeSigners: [g(2)], thresholds: { high: 2 } });
  assert.equal(plan.operations.length, 2);
  assert.equal(plan.authorization.required, 3);
  assert.match(plan.authorization.text, /3 of the 3 signers must approve/);
  const four = account([0, 1, 2, 3], { low: 1, medium: 2, high: 2 });
  assert.equal(planClassicGovern(four, { removeSigners: [g(0), g(1)] }).operations.length, 2);
});

test("a change that would lock payments or the signer list is refused outright", () => {
  const a = account([0, 1, 2], { low: 1, medium: 2, high: 2 });
  assert.match(
    refusal(() => planClassicGovern(a, { thresholds: { high: 4 } })),
    /changing signers needs 4/,
  );
  assert.match(
    refusal(() => planClassicGovern(a, { thresholds: { medium: 4, high: 2 } })),
    /payments need 4/,
  );
  assert.match(
    refusal(() =>
      planClassicGovern(a, { removeSigners: [g(0), g(1)], thresholds: { medium: 2, high: 2 } }),
    ),
    /add up to weight 1/,
  );
  // Too many signers.
  const many = account([0]);
  assert.match(
    refusal(() =>
      planClassicGovern(many, {
        addSigners: Array.from({ length: 21 }, () => ({
          key: Keypair.random().publicKey(),
          weight: 1,
        })),
      }),
    ),
    /at most 20/,
  );
});

test("the signers there are now must be able to authorize the change", () => {
  const stuck = account([0], { low: 1, medium: 1, high: 3 });
  assert.match(
    refusal(() => planClassicGovern(stuck, { thresholds: { high: 1 } })),
    /nobody can approve any change/,
  );
  // Weight 0 signers do not count and a hash signer cannot sign.
  const odd: ClassicAccountInfo = {
    ...account([0, 1], { low: 1, medium: 1, high: 2 }),
    signers: [
      { key: g(0), weight: 1, type: "ed25519_public_key" },
      { key: g(1), weight: 1, type: "ed25519_public_key" },
      { key: "a".repeat(64), weight: 5, type: "sha256_hash" },
    ],
  };
  assert.equal(classicAuthorization(odd).fewest, 2);
});

test("who must approve is the HIGH threshold of the current signers, said in words", () => {
  const equal = classicAuthorization(account([0, 1, 2], { low: 1, medium: 2, high: 2 }));
  assert.equal(equal.fewest, 2);
  assert.match(equal.text, /2 of the 3 signers must approve/);
  assert.match(equal.text, /high threshold/);
  const mixed = classicAuthorization(account([0, 1, 2], { low: 1, medium: 2, high: 3 }, { 0: 2 }));
  assert.equal(mixed.fewest, 2);
  assert.match(mixed.text, /at least 2 of the signers/);
});

test("one key from loss is critical: threshold equal to the total, or one signer left", () => {
  const a = account([0, 1, 2], { low: 1, medium: 2, high: 2 });
  const tight = planClassicGovern(a, { thresholds: { medium: 3, high: 3 } });
  assert.equal(tight.critical, true);
  assert.ok(
    tight.findings.some((f) => f.code === "classic-one-key-from-loss" && f.severity === "critical"),
  );
  // 2-of-3 stays safe.
  const fine = planClassicGovern(a, {
    thresholds: { low: 1 },
    addSigners: [{ key: g(3), weight: 1 }],
  });
  assert.equal(fine.critical, false);
  // One signer left that can reach the high threshold.
  const one = planClassicGovern(account([0, 1], { low: 1, medium: 1, high: 1 }), {
    removeSigners: [g(1)],
  });
  assert.equal(one.critical, true);
  assert.match(one.findings.map((f) => f.message).join(" "), /Only one signer would be left/);
  // By weight: losing the heavy key locks it although the threshold is below the total.
  const heavy = planClassicGovern(account([0, 1, 2], { low: 1, medium: 2, high: 3 }, { 0: 3 }), {
    thresholds: { low: 2 },
  });
  assert.equal(heavy.critical, true);
});

test("payments stopping with one key is a warning, and one key reaching a threshold alone is named", () => {
  const a = account([0, 1, 2], { low: 1, medium: 2, high: 2 });
  const p = planClassicGovern(a, { thresholds: { medium: 3, high: 2 } });
  assert.ok(
    p.findings.some((f) => f.code === "classic-payments-one-key" && f.severity === "warning"),
  );
  assert.equal(p.critical, false);
  const alone = planClassicGovern(a, { thresholds: { medium: 1, high: 1 } });
  assert.ok(alone.findings.some((f) => f.code === "classic-one-key-pays"));
  assert.ok(alone.findings.some((f) => f.code === "classic-one-key-governs"));
});

test("the master key weight is a signer weight and goes with the thresholds in one operation", () => {
  const a: ClassicAccountInfo = {
    ...account([0, 1], { low: 1, medium: 2, high: 2 }),
    signers: [
      { key: treasury.publicKey(), weight: 1, type: "ed25519_public_key" },
      { key: g(0), weight: 1, type: "ed25519_public_key" },
      { key: g(1), weight: 1, type: "ed25519_public_key" },
    ],
  };
  const plan = planClassicGovern(a, {
    masterWeight: 0,
    thresholds: { medium: 2, high: 2, low: 1 },
  });
  assert.equal(plan.operations.length, 1);
  assert.equal(
    plan.after.signers.some((s) => s.key === treasury.publicKey()),
    false,
  );
  assert.match(
    refusal(() =>
      planClassicGovern(account([0], { low: 1, medium: 1, high: 1 }), { masterWeight: 0 }),
    ),
    /Nothing to change|already/,
  );
});

const chunk = (proposal: string, sequence: number, extra: Partial<SlotChunk> = {}): SlotChunk => ({
  proposal,
  chunk: 1,
  sequence: BigInt(sequence),
  maxTime: NOW + 3600,
  state: "pending",
  ...extra,
});

test("the slot: the next number kills what sits on it, later ones stay valid; after-open kills nothing", () => {
  const open = [
    chunk("a".repeat(64), 101),
    chunk("b".repeat(64), 102),
    chunk("c".repeat(64), 100, { closed: true }),
  ];
  const next = planGovernSlot(open, 100n, NOW, false);
  assert.equal(next.sequence, 101n);
  assert.deepEqual(
    next.kills.map((k) => k.proposal[0]),
    ["a"],
  );
  assert.deepEqual(
    next.stays.map((k) => k.proposal[0]),
    ["b"],
  );
  assert.match(next.lines.join("\n"), /shares sequence number 101 with aaaaaaaaaaaa chunk 1/);
  assert.match(next.lines.join("\n"), /--after-open/);
  const after = planGovernSlot(open, 100n, NOW, true);
  assert.equal(after.sequence, 103n);
  assert.equal(after.baseSequence, 102n);
  assert.equal(after.kills.length, 0);
  assert.equal(after.runsFirst.length, 2);
  // A cancelled proposal whose signed copy is still valid holds its number until the copy expires.
  const cancelled = planGovernSlot(
    [
      chunk("d".repeat(64), 101, { closed: true }),
      chunk("e".repeat(64), 102, { closed: true }),
      chunk("f".repeat(64), 101, { closed: true, maxTime: NOW - 1 }),
    ],
    100n,
    NOW,
    false,
  );
  assert.deepEqual(
    cancelled.kills.map((k) => k.proposal[0]),
    ["d"],
  );
  assert.deepEqual(
    cancelled.stays.map((k) => k.proposal[0]),
    ["e"],
  );
  assert.match(
    cancelled.lines.join("\n"),
    /dddddddddddd chunk 1 \(cancelled, its signed copy is still valid\)/,
  );
  assert.doesNotMatch(cancelled.lines.join("\n"), /nothing is killed|must be made again/);
  // Nothing on the number: nothing killed.
  const free = planGovernSlot([chunk("b".repeat(64), 102)], 100n, NOW, false);
  assert.equal(free.kills.length, 0);
  assert.match(free.lines.join("\n"), /nothing is killed/);
  // A lapsed or executed chunk holds nothing.
  const dead = planGovernSlot(
    [
      chunk("a".repeat(64), 101, { maxTime: NOW - 1 }),
      chunk("b".repeat(64), 101, { state: "executed" }),
    ],
    100n,
    NOW,
    false,
  );
  assert.equal(dead.kills.length, 0);
});

// ---- the hypothetical revalidation

const payer = [Keypair.random(), Keypair.random(), Keypair.random()];

function payout(seq: string): Proposal {
  const p = createClassicPayout({
    account: treasury.publicKey(),
    creator: (payer[0] as Keypair).publicKey(),
    accountSequence: seq,
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: NOW,
    lines: [{ to: Keypair.random().publicKey(), amount: "5" }],
  });
  return openProposal(p, NOW);
}

async function approvedBy(p: Proposal, who: readonly Keypair[]): Promise<Proposal> {
  let q = p;
  for (const k of who) {
    q = await addApprovalSession(
      q,
      {
        signer: k.publicKey(),
        approvals: q.chunks.map((c) => ({
          scheme: "classic" as const,
          signature: signClassic(c.signable as never, k),
        })) as ApprovalData[],
      },
      { now: NOW },
    );
  }
  return q;
}

const live: ClassicAccountInfo & { sequence: string } = {
  id: treasury.publicKey(),
  sequence: "100",
  signers: payer.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
  thresholds: { low: 1, medium: 2, high: 2 },
};
const state: ClassicState = { now: NOW + 10, account: live };

test("hypothetical state carries the governance sequence: at or below is dead, above is untouched", async () => {
  const onNext = await approvedBy(payout("100"), [payer[0] as Keypair, payer[1] as Keypair]); // sequence 101
  const behind = await approvedBy(payout("101"), [payer[0] as Keypair, payer[1] as Keypair]); // sequence 102
  const plan = planClassicGovern(live, { thresholds: { low: 2 } });
  const slot = planGovernSlot(
    [chunk(onNext.id, 101), chunk(behind.id, 102)],
    100n,
    NOW + 10,
    false,
  );
  const report = classicGovernImpact([onNext, behind], state, plan, slot);
  const byId = Object.fromEntries(report.items.map((i) => [i.proposalId, i]));
  assert.equal(byId[onNext.id]?.effect, "killed-by-sequence");
  assert.equal(byId[behind.id]?.effect, "unaffected");
  assert.ok(report.caveats.some((c) => /no signer id yet/.test(c)));
});

test("a removed signer's approval is reported lost, and the proposal no longer ready", async () => {
  const p = await approvedBy(payout("101"), [payer[0] as Keypair, payer[1] as Keypair]); // sequence 102
  const plan = planClassicGovern(live, {
    removeSigners: [(payer[1] as Keypair).publicKey()],
    thresholds: { medium: 1, high: 1 },
  });
  const slot = planGovernSlot([chunk(p.id, 102)], 100n, NOW + 10, false);
  const item = classicGovernImpact([p], state, plan, slot).items[0];
  assert.equal(item?.effect, "loses-approvals");
  assert.match(item?.detail ?? "", /counted 2 before, 1 after/);
});

test("built after the open proposals, the change does not touch them", async () => {
  const p = await approvedBy(payout("100"), [payer[0] as Keypair, payer[1] as Keypair]); // sequence 101
  const plan = planClassicGovern(live, {
    removeSigners: [(payer[1] as Keypair).publicKey()],
    thresholds: { medium: 1, high: 1 },
  });
  const slot = planGovernSlot([chunk(p.id, 101)], 100n, NOW + 10, true);
  const item = classicGovernImpact([p], state, plan, slot).items[0];
  assert.equal(item?.effect, "unaffected");
  assert.match(item?.detail ?? "", /runs before the change/);
});

test("a reserve warning names what is missing when signers are added", () => {
  const half = 5_000_000n;
  assert.equal(signerReserveFinding(100_000_000n, 2, 100n, half), undefined);
  assert.equal(signerReserveFinding(100_000_000n, 0, 100n, half), undefined);
  const f = signerReserveFinding(1_000_000n, 2, 100n, half);
  assert.equal(f?.code, "classic-reserve-short");
  assert.match(f?.message ?? "", /1\.0000100 XLM|1\.00001 XLM/);
  assert.match(f?.message ?? "", /raises the account's reserve by 0\.5 XLM/);
  // The network's own base reserve decides, not half a lumen.
  const raised = signerReserveFinding(1_000_000n, 2, 100n, 10_000_000n);
  assert.match(raised?.message ?? "", /by 1 XLM/);
  assert.match(raised?.message ?? "", /needs 2\.00001 XLM/);
  assert.equal(signerReserveFinding(15_000_000n, 2, 100n, half), undefined);
  assert.ok(signerReserveFinding(15_000_000n, 2, 100n, 10_000_000n));
});
