import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type PoolProposal, type Proposal, signProposer } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { runIndependent } from "./independent.js";
import {
  alterAnswer,
  approvalStopped,
  LIES,
  offers,
  verdictLine,
  watchRefusal,
} from "./lying-pool.js";
import { REFERENCE_PAYOUT_PROPOSAL, REFERENCE_SITE } from "./reference.js";
import { testChecker } from "./test-checker.js";
import { classicTreasury, fakePool, testApp } from "./test-support.js";

function appWith(pool: ReturnType<typeof fakePool>, sites: readonly string[] = []): AppEnv {
  const app = testApp(pool, undefined, {}, undefined, sites);
  const checker = testChecker();
  return { ...app, independent: (p: Proposal) => runIndependent(checker, p) };
}

function classicAnswer(): PoolProposal {
  const { proposal, signers } = classicTreasury();
  return {
    proposal,
    proof: signProposer(proposal, signers[0] as Keypair),
    version: 1,
    serverTime: 1000,
  };
}

/** The reference treasury's executed payout, as the pack kept with the app holds it, in the shape the pool answers with. */
function referencePayout(): PoolProposal {
  const pack = JSON.parse(
    readFileSync(
      new URL("../../../../web/public/reference/audit-pack.json", import.meta.url),
      "utf8",
    ),
  ) as { proposals: { proposal: Proposal; proof: PoolProposal["proof"] }[] };
  const bundle = pack.proposals.find((b) => b.proposal.id === REFERENCE_PAYOUT_PROPOSAL);
  assert.ok(bundle, "the reference pack holds the payout");
  return { proposal: bundle.proposal, proof: bundle.proof, version: 1, serverTime: 1000 };
}

test("a classic proposal's copy is refused for each of the three changes, naming the field, and the independent check disagrees", async () => {
  const pool = fakePool({});
  const app = appWith(pool);
  const held = classicAnswer();
  const before = JSON.stringify(held);
  for (const lie of LIES) {
    const r = await watchRefusal(app, held, lie);
    assert.ok(r.refusal, `${lie}: the copy was not refused`);
    assert.match(r.refusal, /does not check out, so it was refused/);
    assert.match(r.refusal, /transaction hash does not match the stored transaction/);
    assert.equal(r.unalteredPasses, true, `${lie}: the unaltered answer must pass`);
    assert.match(r.changed, /in chunk 1: the pool's answer has .+; this altered copy has /);
    if (lie === "amount") {
      // A classic payment's amount reads in the asset's own units next to the stroops.
      assert.match(
        r.changed,
        /has \d+ stroops \([\d.]+ \S+\); this altered copy has \d+ stroops \([\d.]+ \S+\)/,
      );
    }
    assert.ok(r.independent.report.failed > 0, `${lie}: the independent check did not disagree`);
    assert.match(r.independent.text, /DISAGREE/);
    assert.ok(r.independentDiffers.some((l) => /transaction hash: recorded/.test(l)));
    assert.match(approvalStopped(r), /would be refused/);
  }
  assert.equal(JSON.stringify(held), before, "the answer the page holds was changed");
  // What comes back is words and a verdict, never the copy: there is nothing to hand to approve or execute.
  const result = JSON.stringify(await watchRefusal(app, held, "payee"));
  const chunk = held.proposal.chunks[0]?.signable as unknown as { txXdr: string };
  assert.doesNotMatch(result, /txXdr|accountEntry/);
  assert.ok(!result.includes(chunk.txXdr));
  assert.deepEqual(pool.calls, [], "something reached the pool");
});

test("the changed field is named: the payee, the amount and the stated hash each say what they are", async () => {
  const held = classicAnswer();
  const payee = alterAnswer(held, "payee");
  const amount = alterAnswer(held, "amount");
  const digest = alterAnswer(held, "digest");
  assert.ok("field" in payee && /payee in the signed transaction/.test(payee.field));
  assert.ok("field" in amount && /amount in the signed transaction/.test(amount.field));
  assert.ok(
    "field" in amount &&
      amount.now === `${BigInt(amount.was.split(" ")[0] as string) * 10n} stroops`,
  );
  assert.ok("field" in digest && /transaction hash every signer signs/.test(digest.field));
  assert.ok("answer" in payee && "answer" in amount && "answer" in digest);
  // Each copy differs from the held answer in exactly the one place and the held answer is untouched.
  const a = (x: typeof payee): string => ("answer" in x ? JSON.stringify(x.answer) : "");
  assert.notEqual(a(payee), JSON.stringify(held));
  assert.notEqual(a(payee), a(amount));
});

test("the reference payout, a smart transfer: each copy is refused by the real check with its own sentence, and the Rust checker disagrees", async () => {
  const app = appWith(fakePool({}), [REFERENCE_SITE]);
  const held = referencePayout();
  const payee = await watchRefusal(app, held, "payee");
  assert.match(payee.refusal ?? "", /The stated call differs from what the entry authorizes/);
  assert.match(payee.changed, /the payee in the signed authorization, in chunk 1/);
  assert.equal(payee.unalteredPasses, true);
  assert.ok(payee.independent.report.failed > 0);
  assert.ok(payee.independentDiffers.some((l) => /digest every signer approves: recorded/.test(l)));
  const amount = await watchRefusal(app, held, "amount");
  assert.match(amount.refusal ?? "", /The stated call differs from what the entry authorizes/);
  assert.match(amount.changed, /an amount in the signed authorization \(transfer\), in chunk 1/);
  // The altered amount is shown in base units and in the token's own units, side by side.
  const shown =
    /has (\d+) base units \(([\d.]+) XLM\); this altered copy has (\d+) base units \(([\d.]+) XLM\)/.exec(
      amount.changed,
    );
  assert.ok(shown, amount.changed);
  const [, wasBase, wasXlm, nowBase, nowXlm] = shown as unknown as string[];
  assert.equal(BigInt(nowBase as string), BigInt(wasBase as string) * 10n);
  assert.equal(Number(wasXlm) * 1e7, Number(wasBase));
  assert.equal(Number(nowXlm) * 1e7, Number(nowBase));
  assert.ok(amount.independent.report.failed > 0);
  const digest = await watchRefusal(app, held, "digest");
  assert.match(digest.refusal ?? "", /The digest does not match the entry/);
  assert.match(
    digest.changed,
    /the digest every signer approves, as the pool states it, in chunk 1/,
  );
  assert.ok(
    digest.independentDiffers.some((l) => /digest every signer approves: recorded/.test(l)),
  );
});

test("a copy that is not altered passes the same path, so a refusal is the change's doing", async () => {
  const app = appWith(fakePool({}), [REFERENCE_SITE]);
  for (const held of [referencePayout(), classicAnswer()]) {
    const r = await watchRefusal(app, held, "digest");
    assert.equal(r.unalteredPasses, true);
    const plain = await runIndependent(testChecker(), held.proposal);
    assert.equal(plain.report.failed, 0, "the unaltered proposal must pass the independent check");
  }
});

test("a proposal with no amount or no payee in its signed bytes says so and offers nothing to press", () => {
  const held = classicAnswer();
  const chunk = held.proposal.chunks[0];
  assert.ok(chunk);
  const all = offers(held);
  assert.deepEqual(
    all.map((o) => o.lie),
    ["payee", "amount", "digest"],
  );
  assert.ok(all.every((o) => o.available));
  const none = alterAnswer({ ...held, proposal: { ...held.proposal, chunks: [] } }, "amount");
  assert.ok("why" in none && /no amount/.test(none.why));
});

test("the section can sign, post and send nothing: its two files import none of the code that approves, executes, posts or sends", () => {
  const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");
  const files = [
    read("../../../src/data/lying-pool.ts"),
    read("../../../src/pages/lying-pool.tsx"),
  ];
  const forbidden =
    /from "\.\/(?:approve|execute|signing|lifecycle|create|govern|orders|rent|propose|sent-notes)\.js"|from "\.\.\/data\/(?:approve|execute|signing|lifecycle|create|govern|orders|rent|propose|sent-notes)\.js"|from "\.\/(?:approve|execute|lifecycle)\.js"/;
  for (const source of files) {
    assert.doesNotMatch(source, forbidden);
    assert.doesNotMatch(
      source,
      /\b(?:sendTransaction|\.create\(|\.approve\(|\.execute\(|postApproval|method: "(?:POST|PUT|DELETE)")/,
    );
  }
});

test("a result opens with its verdict in one line: refused and what differs, or not refused and what to do", () => {
  const r = (lie: "payee" | "amount" | "digest", refusal?: string) =>
    ({ lie, refusal }) as unknown as Parameters<typeof verdictLine>[0];
  assert.equal(
    verdictLine(r("payee", "x")),
    "Refused: the payee differs from what the entry authorizes.",
  );
  assert.match(verdictLine(r("amount", "x")), /^Refused: the amount differs/);
  assert.match(verdictLine(r("digest", "x")), /^Refused: the stated digest differs/);
  assert.match(verdictLine(r("payee")), /^Not refused: .*do not sign anything on this page\.$/);
});
