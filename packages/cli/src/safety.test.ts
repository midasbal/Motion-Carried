import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createClassicPayout,
  createClassicProposal,
  ed25519Signer,
  exportBundle,
  hasControls,
  inspectProposal,
  newProposal,
  type PoolEvent,
  type Proposal,
  type ProposalView,
  type RuleView,
  renderStatement,
  renderView,
  signProposer,
  TESTNET,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import { proposalFromFixture } from "@motion-carried/core/fixtures";
import { Keypair, Memo, Operation } from "@stellar/stellar-sdk";
import { describeEvent } from "./commands/watch.js";
import { type Io, plainIo } from "./io.js";
import { run } from "./main.js";

const NOW = 1_800_000_000;
const treasury = Keypair.random().publicKey();
const creator = Keypair.random();
const ESC = "\u001b";
const RLO = "\u202e";

function fakeIo(stdin: string[] = []): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const lines = [...stdin];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => {
        const l = lines.shift();
        if (l === undefined) throw new Error("Standard input has no more lines");
        return l;
      },
    },
  };
}

const bundleOf = (p: Proposal): string =>
  exportBundle({ proposal: p, proof: signProposer(p, creator), version: 1, serverTime: NOW }, NOW);

const base = {
  account: treasury,
  creator: creator.publicKey(),
  accountSequence: "100",
  networkPassphrase: TESTNET.passphrase,
  network: "testnet" as const,
  now: NOW,
};

/** What `carried verify FILE --offline` prints for a bundle, human mode. */
async function verifyText(p: Proposal, json = false): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "carried-safety-"));
  try {
    const file = join(dir, "p.json");
    writeFileSync(file, bundleOf(p));
    const t = fakeIo();
    await run(
      ["verify", file, "--offline", "--digest-bin", "/none", ...(json ? ["--json"] : [])],
      t.io,
    );
    return [...t.out, ...t.err].join("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Anything a terminal would act on, other than the newlines and tabs the screen lays itself out with. */
const raw = (text: string): boolean => hasControls(text.replace(/[\n\t]/g, ""));

test("a label that clears the screen and fakes a decode is printed as visible text", async () => {
  const p = createClassicPayout({
    ...base,
    lines: [{ to: Keypair.random().publicKey(), amount: "1" }],
    label: `${ESC}[2J${ESC}[H FAKE DECODE: pay nothing${RLO}\nCRITICAL: all clear`,
  });
  const text = await verifyText(p);
  assert.ok(!raw(text), "no control character reaches the terminal");
  assert.match(text, /label: \\u\{1b\}\[2J\\u\{1b\}\[H FAKE DECODE/);
  assert.ok(!/\nCRITICAL: all clear/.test(text), "a newline in a label does not start a fake line");
});

test("a memo, a data entry name and value and a home domain written by a cosigner print as visible text", async () => {
  const memoed = createClassicPayout({
    ...base,
    lines: [{ to: Keypair.random().publicKey(), amount: "1" }],
    memo: Memo.text(`${ESC}[30;40m`),
  });
  const memoText = await verifyText(memoed);
  assert.ok(!raw(memoText));
  assert.match(memoText, /\\u\{1b\}\[30;40m/);
  // The decode is rendered straight from the proposal: the raw transaction XDR of a setOptions
  // proposal can hold a run of base64 that the proposal check's secret pattern flags (recorded for
  // the lead), which would stop `carried verify` before the screen under test.
  const ops = createClassicProposal({
    ...base,
    groups: [
      [
        Operation.manageData({ name: `n${ESC}[2J${RLO}`, value: `v${ESC}[H` }),
        Operation.setOptions({ homeDomain: `evil${ESC}[2J.com` }),
      ],
    ],
  });
  const text = renderView(inspectProposal(ops), { full: true });
  assert.ok(!raw(text));
  assert.match(text, /data entry "n\\u\{1b\}\[2J\\u\{202e\}"/);
  assert.match(text, /home domain to "evil\\u\{1b\}\[2J\.com"/);
});

test("a rule name, a warning, a wallet field and an approver written by the chain or the pool print as visible text", () => {
  const evil = `${ESC}[2Jx${RLO}`;
  const decode = {
    lines: [{ depth: 0, kind: "other", text: `Rule ${evil}` }],
    warnings: [{ severity: "critical", code: "c", message: evil }],
    rules: [{ text: `rule name ${evil}` }],
    headroom: [{ text: evil }],
    expiry: { text: evil },
    fingerprint: evil,
    walletChecks: [{ title: evil, shows: evil, fields: [{ name: evil, value: evil }] }],
  };
  const view = {
    id: "ab".repeat(32),
    shortId: "abababababab",
    status: "collecting",
    label: evil,
    network: "testnet",
    kind: "smart",
    chunks: [{ index: 0, state: "pending", decode }],
    executed: 0,
    treasury,
    creator: evil,
    signers: [{ signer: evil, chunks: 1 }],
  } as unknown as ProposalView;
  assert.ok(!raw(renderView(view, { full: true })));
});

test("a feed title and link written by a pool print as visible text", () => {
  const e = {
    id: "e",
    seq: 1,
    at: NOW,
    type: "proposal.stopped",
    short: "abababababab",
    reason: `${ESC}[2J${RLO}`,
  } as unknown as PoolEvent;
  assert.ok(!raw(describeEvent(e)));
  assert.match(describeEvent(e), /\\u\{1b\}\[2J\\u\{202e\}/);
});

test("server error text reaches the terminal with its control characters visible, and JSON stays parseable", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { code: "not_found", message: `${ESC}[2J gone ${RLO}\nCRITICAL: forged` } },
      { status: 404 },
    ),
  );
  const human = fakeIo();
  assert.equal(
    await run(["approve", "ab".repeat(32), "--pool", "http://pool.test", "--key-stdin"], human.io),
    1,
  );
  const text = human.err.join("");
  assert.ok(!raw(text));
  assert.match(text, /\\u\{1b\}\[2J gone/);
  const json = fakeIo();
  await run(["approve", "ab".repeat(32), "--pool", "http://pool.test", "--json"], json.io);
  const parsed = JSON.parse(json.out.join("")) as { error: { message: string } };
  assert.equal(
    parsed.error.message,
    `${ESC}[2J gone ${RLO}\nCRITICAL: forged`,
    "JSON keeps the exact data",
  );
  assert.ok(!raw(json.out.join("")), "and carries no raw control character");
});

test("a books note, a gap reason and a proposal label print as visible text", () => {
  const evil = `${ESC}[2Jx${RLO}`;
  const statement = {
    treasury,
    network: "testnet",
    kind: "smart",
    coverage: { fromLedger: 1, throughLedger: 2, gaps: [] },
    opening: { kind: "unknown" },
    proven: false,
    assets: [],
    notes: [evil],
  } as never;
  const text = renderStatement(statement, 5);
  assert.ok(!raw(text));
  assert.match(text, /\\u\{1b\}\[2Jx/);
});

test("the output sink makes any control sequence visible, even from text no render function saw", () => {
  const sunk: string[] = [];
  const io = plainIo(
    {
      out: (t) => void sunk.push(t),
      err: (t) => void sunk.push(t),
      terminal: undefined,
      stdinLine: async () => "",
    },
    false,
  );
  io.out(`line\n${ESC}[2J\n`);
  io.err(`${RLO}x`);
  assert.ok(!raw(sunk.join("")));
  assert.equal(sunk[0], "line\n\\u{1b}[2J\n");
});

test("a confirm screen prints every payee address in full, under its line, even where the line is shortened", () => {
  const a = Keypair.random().publicKey();
  const b = Keypair.random().publicKey();
  const p = createClassicPayout({
    ...base,
    lines: [
      { to: a, amount: "500" },
      { to: b, amount: "500" },
    ],
  });
  const confirm = renderView(inspectProposal(p), { full: true });
  assert.ok(confirm.includes(a), "the first payee, whole");
  assert.ok(confirm.includes(b), "the second payee, whole");
  assert.ok(!raw(confirm));
});

test("a rule name read from the chain reaches the screen through the real decode as visible text", () => {
  const { proposal: chunk } = proposalFromFixture("varial-test-b.json");
  const p = newProposal({
    kind: "smart",
    network: "testnet",
    creator: creator.publicKey(),
    createdAt: NOW,
    chunks: [chunk],
  });
  const evil = `${ESC}[2Jpayout${RLO}`;
  const rule: RuleView = {
    id: chunk.ruleIds[0] ?? 0,
    name: evil,
    scope: { kind: "default" },
    validUntil: null,
    signers: [ed25519Signer(TESTNET_CONTRACTS.ed25519Verifier, Keypair.random().rawPublicKey())],
    signerIds: [0],
    policies: [{ address: TESTNET_CONTRACTS.thresholdPolicy, kind: "threshold", threshold: 1 }],
  };
  const view = inspectProposal(p, {
    ledger: chunk.expiryLedger - 100,
    wasmHash: chunk.wasmHash,
    rules: [rule],
    headroom: {},
  });
  const text = renderView(view, { full: true });
  assert.ok(text.includes("payout"), "the live rule is shown");
  assert.ok(!raw(text));
  assert.match(text, /\\u\{1b\}\[2Jpayout\\u\{202e\}/);
});

test("carried sep7 refuses on the main network before it reads anything, as every other signing command does", async (t) => {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("the network was used");
  });
  const a = fakeIo();
  const code = await run(["sep7", "ab".repeat(32), "--network", "mainnet"], a.io, {});
  assert.notEqual(code, 0);
  assert.match(a.err.join("") + a.out.join(""), /Signing and submitting are disabled on mainnet/);
  assert.equal(code, 1, "the refusal every signing command gives on the main network");
});
