import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  APPROVERS,
  BOOKS_DIFFERENCE,
  BOOKS_PROOF,
  CHAIN_BALANCE,
  CLOSING_BALANCE,
  lumens,
  MONEY_IN,
  MONEY_OUT,
  MOVEMENTS,
  OPENING_BALANCE,
  OPENING_LEDGER,
  ORDER,
  PAYOUT,
  PROVED_THROUGH,
  STEPS,
  TREASURY,
  WALK_PAYOUT,
} from "./facts.js";

interface Line {
  movement: { ledger: number; closedAt: number; delta: string; counterparty?: string };
  balanceAfter: string;
}
interface Pack {
  statement: {
    treasury: string;
    opening: { ledger: number };
    coverage: { throughLedger: number };
    assets: {
      asset: string;
      opening: string;
      closing: string;
      lines: Line[];
      totals: { received: string; sent: string };
      proof: {
        text: string;
        computed: string;
        difference: string;
        chain: { balance: string; ledger: number };
      };
    }[];
  };
  provenance: { ruleIds: number[]; approvers: { label: string }[] }[];
  proposals: {
    proposal: {
      id: string;
      label: string;
      approvals: { seenLedger: number; createdAt: number }[];
      history: { at: number; event: string }[];
      headroom: { ledger: number }[];
      chunks: { ledger: number }[];
    };
  }[];
}

const pack = JSON.parse(
  readFileSync(new URL("../../../../public/reference/audit-pack.json", import.meta.url), "utf8"),
) as Pack;

test("the sections' figures about the reference treasury are the recorded pack's", () => {
  const s = pack.statement;
  assert.equal(TREASURY, s.treasury);
  assert.equal(OPENING_LEDGER, s.opening.ledger);
  assert.equal(PROVED_THROUGH, s.coverage.throughLedger);
  const xlm = s.assets.find((a) => a.asset === "native");
  assert.ok(xlm);
  assert.equal(BigInt(xlm.opening), OPENING_BALANCE);
  assert.equal(BigInt(xlm.closing), CLOSING_BALANCE);
  assert.equal(xlm.lines.length, MOVEMENTS.length);
  xlm.lines.forEach((l, i) => {
    const m = MOVEMENTS[i];
    assert.equal(l.movement.ledger, m?.ledger);
    assert.equal(l.movement.closedAt, m?.closedAt);
    assert.equal(BigInt(l.movement.delta), m?.delta);
    assert.equal(BigInt(l.balanceAfter), m?.after);
  });
  // Each balance is the one before it plus the movement, from the opening to the closing.
  let running = OPENING_BALANCE;
  for (const m of MOVEMENTS) {
    running += m.delta;
    assert.equal(running, m.after);
  }
  assert.equal(running, CLOSING_BALANCE);
  assert.ok(xlm.proof.text.startsWith(BOOKS_PROOF.slice(0, -1)));
  // The books chart's two big figures and its add-up: what the pack computed, what the chain reported, the difference, and the totals in and out.
  assert.equal(BigInt(xlm.proof.computed), CLOSING_BALANCE);
  assert.equal(BigInt(xlm.proof.chain.balance), CHAIN_BALANCE);
  assert.equal(xlm.proof.chain.ledger, PROVED_THROUGH);
  assert.equal(BigInt(xlm.proof.difference), BOOKS_DIFFERENCE);
  assert.equal(CHAIN_BALANCE - CLOSING_BALANCE, BOOKS_DIFFERENCE);
  assert.equal(BigInt(xlm.totals.received), MONEY_IN);
  assert.equal(BigInt(xlm.totals.sent), MONEY_OUT);
  assert.equal(OPENING_BALANCE + MONEY_IN - MONEY_OUT, CLOSING_BALANCE);
});

test("the life of the payout is the record's: its proposal, its approvals, its ledgers", () => {
  const p = pack.proposals.find((x) => x.proposal.id === PAYOUT.id)?.proposal;
  assert.ok(p);
  assert.equal(p.label, PAYOUT.label);
  assert.equal(p.approvals.length, PAYOUT.signatures);
  assert.equal(p.chunks[0]?.ledger, PAYOUT.executedLedger);
  const byId = new Map(STEPS.map((step) => [step.id, step]));
  assert.equal(byId.get("proposed")?.ledger, p.headroom[0]?.ledger);
  assert.equal(byId.get("proposed")?.at, p.history.find((h) => h.event === "open")?.at);
  assert.equal(byId.get("recomputed")?.ledger, p.approvals[0]?.seenLedger);
  assert.equal(byId.get("recomputed")?.at, p.approvals[0]?.createdAt);
  assert.equal(byId.get("approved")?.ledger, p.approvals[1]?.seenLedger);
  assert.equal(byId.get("approved")?.at, p.history.find((h) => h.event === "revalidate")?.at);
  assert.equal(byId.get("executed")?.ledger, PAYOUT.executedLedger);
  assert.equal(byId.get("executed")?.at, p.history.find((h) => h.event === "settle-chunk")?.at);
  assert.equal(byId.get("books")?.ledger, PROVED_THROUGH);
  // The steps run forward in ledgers.
  for (let i = 1; i < STEPS.length; i++) {
    assert.ok((STEPS[i]?.ledger ?? 0) > (STEPS[i - 1]?.ledger ?? 0));
  }
  const paid = pack.provenance.find(
    (x) => x.ruleIds.includes(PAYOUT.rule) && x.approvers.length === 2,
  );
  assert.deepEqual(
    paid?.approvers.map((a) => a.label),
    [...APPROVERS],
  );
  assert.equal(lumens(-(MOVEMENTS[1]?.delta ?? 0n)), PAYOUT.amount);
  const walk = pack.proposals.find((x) => x.proposal.label === WALK_PAYOUT.label)?.proposal;
  assert.equal(walk?.chunks[0]?.ledger, WALK_PAYOUT.executedLedger);
});

test("the standing order's two payments are the books' two movements that nobody signed for", () => {
  const xlm = pack.statement.assets.find((a) => a.asset === "native");
  const paid = xlm?.lines.filter((l) => l.movement.counterparty === ORDER.payee) ?? [];
  assert.equal(paid.length, ORDER.sent.length);
  paid.forEach((l, i) => {
    assert.equal(l.movement.ledger, ORDER.sent[i]?.ledger);
    assert.equal(l.movement.closedAt, ORDER.sent[i]?.closedAt);
    assert.equal(lumens(-BigInt(l.movement.delta)), ORDER.amount);
  });
  // Both ran under rule 4, with no approver; the gap between them is more than one period.
  const underOrder = pack.provenance.filter((x) => x.ruleIds.includes(ORDER.rule));
  assert.equal(underOrder.length, ORDER.sent.length);
  assert.ok(underOrder.every((x) => x.approvers.length === 0));
  const gap = (ORDER.sent[1]?.closedAt ?? 0) - (ORDER.sent[0]?.closedAt ?? 0);
  assert.ok(gap >= ORDER.everySeconds);
});

test("lumens prints every digit and no more", () => {
  assert.equal(lumens(12345678n), "1.2345678");
  assert.equal(lumens(10000000n), "1");
  assert.equal(lumens(99967654322n), "9,996.7654322");
  assert.equal(lumens(-12345678n), "-1.2345678");
});
