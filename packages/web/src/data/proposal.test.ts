import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type PoolProposal, signProposer, TESTNET_CONTRACTS } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import {
  limitTokensOf,
  loadProposal,
  missingProposalText,
  pageOfProposal,
  sentencesOf,
  statusShown,
} from "./proposal.js";
import { classicTreasury, fakePool, ID, POOL_ERROR, TOKEN, testApp } from "./test-support.js";

test("a proposal the pool does not have is a sentence, with the pointer to the tokens page when none is held", async () => {
  const app = testApp(fakePool({ [`/v1/proposals/${ID}`]: POOL_ERROR("not_found", "no") }));
  const out = await loadProposal(app, ID);
  assert.deepEqual(out, {
    found: false,
    message:
      "No proposal has this id; if the treasury has private reads, save its read token on the Private treasuries page.",
  });
});

test("with a token held the sentence no longer sends the person to the tokens page", () => {
  const app = testApp(fakePool({}));
  app.tokens.keep(
    {
      pool: "https://pool.test",
      network: "testnet",
      treasury: "CT",
      token: TOKEN,
      id: "1".repeat(16),
      issuer: "G",
      issuedAt: 1,
      expiresAt: 5000,
    },
    false,
    1000,
  );
  assert.match(missingProposalText(app), /do not open it/);
});

test("any other failure of the pool is raised, not turned into a missing proposal", async () => {
  const app = testApp(fakePool({ [`/v1/proposals/${ID}`]: POOL_ERROR("bad_request", "refused") }));
  await assert.rejects(loadProposal(app, ID), /refused/);
});

test("a proposal that nothing holds has no held reasons, and the screen text says none", async () => {
  const { proposal, horizon } = classicTreasury();
  const app = testApp(fakePool({}), { horizon });
  const page = await pageOfProposal(app, { proposal } as PoolProposal, "a test");
  assert.deepEqual(page.held, []);
  assert.doesNotMatch(page.decode, /Held:/);
});

test("a pool that answers with a proposal changed after it was made is refused by every loader that reads one, and the honest answer is accepted", async () => {
  const { proposal, horizon, signers } = classicTreasury();
  const honest = {
    proposal,
    proof: signProposer(proposal, signers[0] as Keypair),
    version: 1,
    serverTime: 1000,
  };
  const first = proposal.chunks[0];
  assert.ok(first);
  const signable = first.signable as unknown as { txXdr: string; txHash: string };
  const altered = {
    ...honest,
    proposal: {
      ...proposal,
      chunks: [{ ...first, signable: { ...signable, txHash: "00".repeat(32) } }],
    },
  };
  const serve = (body: unknown) =>
    testApp(fakePool({ [`/v1/proposals/${proposal.id}`]: body }), { horizon });
  const ok = await loadProposal(serve(honest), proposal.id);
  assert.equal(ok.found, true, "the honest answer is shown");
  const sentence = /The pool sent data that does not check out, so it was refused: /;
  await assert.rejects(loadProposal(serve(altered), proposal.id), sentence);
  const { loadApprove } = await import("./approve.js");
  const { loadExecute } = await import("./execute.js");
  const { loadLifecycle } = await import("./lifecycle.js");
  for (const [name, load] of [
    ["approve", loadApprove],
    ["execute", loadExecute],
    ["lifecycle", loadLifecycle],
  ] as const) {
    await assert.rejects(
      load(serve(altered), proposal.id),
      sentence,
      `${name} took a changed proposal`,
    );
  }
});

test("a proposal page leads with what it does in plain sentences, one for each payment, at most three and the rest counted", () => {
  const pay = (text: string) => ({ lines: [{ kind: "payout", text, pays: {} }] });
  const decodes = (n: number) =>
    Array.from({ length: n }, (_, i) => pay(`Send ${i + 1} XLM to GD3D`)) as unknown as Parameters<
      typeof sentencesOf
    >[0];
  assert.deepEqual(sentencesOf(decodes(1)), {
    sentences: ["Send 1 XLM to GD3D"],
    moreSentences: 0,
  });
  const five = sentencesOf(decodes(5));
  assert.equal(five.sentences.length, 3);
  assert.equal(five.moreSentences, 2);
  // A chunk with neither a payment nor a change is told by its first line.
  const other = sentencesOf([
    {
      lines: [
        { kind: "call", text: "Call something" },
        { kind: "call", text: "second" },
      ],
    },
  ] as unknown as Parameters<typeof sentencesOf>[0]);
  assert.deepEqual(other.sentences, ["Call something"]);
});

const hex = (s: string): string => Buffer.from(s, "utf8").toString("hex");
const NATIVE = TESTNET_CONTRACTS.nativeAsset;

/** A change of a spending limit as the decode records it: the text it writes and the data the text is made from. */
function limitLine(text: string, limit: bigint, token: string = NATIVE, name = "payout XLM") {
  return {
    kind: "governance",
    text,
    change: {
      kind: "set-limit",
      policy: "CPOLICY",
      limit,
      account: "CTREASURY",
      rule: { id: 2, scope: { kind: "call", contract: token }, nameHex: hex(name) },
    },
  };
}

test("a spending limit change leads in the token's units, whether or not the treasury's own rules were read, and keeps the decode's aside out of the lead", () => {
  const notRead = limitLine(
    'Change the spending limit of rule 2 (the call calls it "payout XLM"; the treasury\'s own rules were not read here) to 3000000000 base units per period.',
    3_000_000_000n,
  );
  const read = limitLine(
    'Change the spending limit of rule 2 "payout XLM" to 300 XLM per period.',
    3_000_000_000n,
  );
  const lead = 'Change the spending limit of rule 2 "payout XLM" to 300 XLM per period.';
  for (const line of [notRead, read]) {
    const said = sentencesOf([{ lines: [line] }] as unknown as Parameters<typeof sentencesOf>[0]);
    assert.deepEqual(said.sentences, [lead]);
  }
  assert.doesNotMatch(lead, /were not read here/);
  // The decode's own line is not changed: it still carries the aside and the base units.
  assert.match(notRead.text, /were not read here\) to 3000000000 base units per period/);
});

test("a spending limit of a token whose decimals are not known stays in the decode's own words, in base units, and a limit in another token's decimals is written in them", () => {
  const OTHER: string = "CBTOKENWITHSIXDECIMALS";
  const text =
    'Change the spending limit of rule 2 (the call calls it "payout XLM"; the treasury\'s own rules were not read here) to 3000000000 base units per period.';
  const line = limitLine(text, 3_000_000_000n, OTHER);
  const asked = (units?: Parameters<typeof sentencesOf>[1]) =>
    sentencesOf([{ lines: [line] }] as unknown as Parameters<typeof sentencesOf>[0], units)
      .sentences;
  assert.deepEqual(
    asked(),
    [text],
    "no decimals read: a guessed unit would be wrong by a power of ten",
  );
  assert.deepEqual(asked({ [OTHER]: { symbol: "USDC", decimals: 6 } }), [
    'Change the spending limit of rule 2 "payout XLM" to 3000 USDC per period.',
  ]);
  assert.deepEqual(
    limitTokensOf([{ lines: [line] }] as unknown as Parameters<typeof limitTokensOf>[0]),
    [OTHER],
  );
});

test("the status line shows the newest read: the pool's answer to an approval until the page has been read again", () => {
  const page = { status: "collecting" } as unknown as Parameters<typeof statusShown>[0];
  const reread = { status: "ready" } as unknown as Parameters<typeof statusShown>[0];
  assert.equal(statusShown(page, undefined), "collecting");
  assert.equal(statusShown(page, { status: "ready", on: page }), "ready");
  // After the page was read again it is another page, and what it read stands.
  assert.equal(statusShown(reread, { status: "collecting", on: page }), "ready");
  // The proposal page takes the pool's answer and shows it through this rule.
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const detail = readFileSync(`${here.replace("/data/", "/pages/")}proposal-view.tsx`, "utf8");
  assert.match(detail, /Status: \{statusShown\(page, signing\.later\)\}/);
  const view = readFileSync(`${here.replace("/data/", "/pages/")}proposal.tsx`, "utf8");
  assert.match(view, /setLater\(\{ status, on: shown \}\)/);
  const approve = readFileSync(`${here.replace("/data/", "/pages/")}approve.tsx`, "utf8");
  assert.match(approve, /onChanged\(result\.status\)/);
});

test("the payee check is waited for once on the page: the lifecycle section adds no second still-waiting line for it", () => {
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const approve = readFileSync(`${here.replace("/data/", "/pages/")}approve.tsx`, "utf8");
  const lifecycle = readFileSync(`${here.replace("/data/", "/pages/")}lifecycle.tsx`, "utf8");
  assert.equal(approve.match(/<StillWaiting active what="the chain and the pool"/g)?.length, 1);
  assert.doesNotMatch(lifecycle, /<StillWaiting active what="the chain and the pool"/);
  // The signers read is a different wait and keeps its own line.
  assert.match(lifecycle, /<StillWaiting active what="the chain"/);
});

test("a rule that creates a standing order leads as a standing order with its terms, and any other new rule keeps the decode's own first line", () => {
  const terms =
    "pays exactly 1500 USDC to GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37 (no memo id), once every 30 days (2,592,000 seconds), 12 payments in all (18000 USDC), the first from 2027-01-15 08:00 UTC.";
  const order = [
    {
      kind: "governance",
      text: 'Add a new rule named "rent-acme". Scope: only calls to the token USDC; no expiry. Approved under rule 1.',
      change: {},
    },
    { kind: "governance", text: "Signers: none" },
    { kind: "governance", text: `Policy: standing order (CABC): ${terms}` },
  ];
  const plainRule = [
    { kind: "governance", text: 'Add a new rule named "ops". Scope: any call.', change: {} },
    { kind: "governance", text: "Policy: threshold (CABC): needs 2 of 3 approvals." },
  ];
  const said = sentencesOf([{ lines: order }, { lines: plainRule }] as unknown as Parameters<
    typeof sentencesOf
  >[0]);
  assert.deepEqual(said.sentences, [
    `Add a standing order "rent-acme": ${terms}`,
    'Add a new rule named "ops". Scope: any call.',
  ]);
});
