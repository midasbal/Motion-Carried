import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { buildClassicProposal } from "./classic/proposal.js";
import { proposalFromFixture } from "./fixtures.js";
import {
  type AskChecker,
  compareIndependent,
  independentCoverage,
  independentDisagreement,
  independentNotRun,
  independentRequests,
  paidDetail,
  VERSION_REQUEST,
} from "./independent.js";
import { TESTNET } from "./network.js";
import type { Proposal } from "./proposals/model.js";

/**
 * The comparison the command line and the browser share, run against the real checker: the
 * WebAssembly file shipped in contracts/artifacts, started here in Node (it takes no imports).
 * No stand-in checker stands in for it.
 */
// Node has WebAssembly; the library's types do not declare it, so the little used here is declared.
declare const WebAssembly: {
  instantiate(bytes: Uint8Array, imports: object): Promise<{ instance: { exports: object } }>;
};
interface CheckerMemory {
  buffer: ArrayBuffer;
}
const wasm = readFileSync(
  new URL("../../../contracts/artifacts/digest_check.wasm", import.meta.url),
);
const { instance } = await WebAssembly.instantiate(wasm, {});
const x = instance.exports as unknown as {
  memory: CheckerMemory;
  alloc: (n: number) => number;
  answer_line: (p: number, n: number) => number;
  release: (p: number, n: number) => void;
};
const askLine = (line: string): string => {
  const bytes = new TextEncoder().encode(line);
  const at = x.alloc(bytes.length);
  new Uint8Array(x.memory.buffer, at, bytes.length).set(bytes);
  const out = x.answer_line(at, bytes.length);
  const size = new DataView(x.memory.buffer).getUint32(out, true);
  const text = new TextDecoder().decode(new Uint8Array(x.memory.buffer, out + 4, size));
  x.release(out, 4 + size);
  return text;
};
const ask: AskChecker = async (lines) => lines.map(askLine);

const answersFor = (p: Proposal): Promise<string[]> => ask(independentRequests(p));
const asProposal = (signable: unknown): Proposal =>
  ({ chunks: [{ signable }] }) as unknown as Proposal;

const smart = (name: string) => proposalFromFixture(name).proposal;
const classic = (amount: string, payee = Keypair.random().publicKey()) =>
  buildClassicProposal({
    account: Keypair.random().publicKey(),
    accountSequence: "100",
    operations: [Operation.payment({ destination: payee, asset: Asset.native(), amount })],
    networkPassphrase: TESTNET.passphrase,
    maxTime: 2_000_000_000,
  });

const failedRows = (p: Proposal, answers: readonly string[]): string[] =>
  compareIndependent(p, answers)
    .checks.filter((c) => !c.ok)
    .map((c) => c.what);

/** The TypeScript decode refuses a chunk whose recorded hashes are not its own, which is a second failed row, the payments. */
const PAID = "what is paid (token, payee, amount)";

test("the checker asked for its version answers a source stamp", async () => {
  const [stamp] = await ask([VERSION_REQUEST]);
  assert.match(stamp ?? "", /^[0-9a-f]{64}$/);
});

test("every recorded smart proposal and a classic one agree with the checker, row by row", async () => {
  for (const name of ["smart-ed25519.json", "smart-delegated.json", "varial-test-b.json"]) {
    const p = asProposal(smart(name));
    const report = compareIndependent(p, await answersFor(p));
    assert.equal(report.available, true, name);
    assert.equal(report.failed, 0, name);
    assert.deepEqual(
      report.checks.map((c) => c.what),
      [
        "signature payload",
        "digest every signer approves",
        "account, read from the signed entry",
        "expiry ledger, read from the signed entry",
        "rule ids, one per authorization context",
        "what is paid (token, payee, amount)",
      ],
      name,
    );
  }
  const c = asProposal(classic("5.5"));
  const report = compareIndependent(c, await answersFor(c));
  assert.equal(report.failed, 0);
  assert.deepEqual(
    report.checks.map((x) => x.what),
    ["transaction hash", "what is paid (token, payee, amount)"],
  );
});

test("a recorded payload, digest, account, expiry or rule id count that was changed fails on its own row", async () => {
  const base = smart("smart-ed25519.json");
  const answers = await answersFor(asProposal(base));
  const flip = (hex: string): string => `${hex.startsWith("0") ? "1" : "0"}${hex.slice(1)}`;
  const cases: [string, Partial<typeof base>, string][] = [
    ["payload", { payload: flip(base.payload) }, "signature payload"],
    ["digest", { digest: flip(base.digest) }, "digest every signer approves"],
    [
      "account",
      { account: smart("varial-test-b.json").account },
      "account, read from the signed entry",
    ],
    [
      "expiry",
      { expiryLedger: base.expiryLedger + 1 },
      "expiry ledger, read from the signed entry",
    ],
    ["rule ids", { ruleIds: [0, 0] }, "rule ids, one per authorization context"],
  ];
  for (const [name, change, row] of cases) {
    const rows = failedRows(asProposal({ ...base, ...change }), answers);
    assert.equal(rows[0], row, name);
    assert.ok(
      rows.every((r) => r === row || r === PAID),
      name,
    );
  }
});

test("a classic transaction hash that was changed fails on its row", async () => {
  const base = classic("5");
  const answers = await answersFor(asProposal(base));
  const hash = `${base.txHash.startsWith("0") ? "1" : "0"}${base.txHash.slice(1)}`;
  const rows = failedRows(asProposal({ ...base, txHash: hash }), answers);
  assert.equal(rows[0], "transaction hash");
  assert.ok(rows.every((r) => r === "transaction hash" || r === PAID));
});

test("a payee or an amount read differently by the two implementations fails on the payment row, and says where", async () => {
  // The checker reads the signed bytes of another proposal for its list of payments: the same
  // program, a different payee or amount than the TypeScript decode read from this one.
  const here = asProposal(classic("5", Keypair.random().publicKey()));
  const otherAmount = asProposal(classic("6"));
  const sameChunk = (a: Proposal, b: Proposal): string[] => {
    const asked = independentRequests(a);
    const other = independentRequests(b);
    return [asked[0] as string, other[1] as string].map(askLine);
  };
  const lines = sameChunk(here, otherAmount);
  const rows = compareIndependent(here, lines).checks.filter((c) => !c.ok);
  assert.deepEqual(
    rows.map((r) => r.what),
    ["what is paid (token, payee, amount)"],
  );
  assert.match(
    rows[0]?.detail ?? "",
    /^payment 1: the TypeScript decode reads .*, the Rust checker reads /,
  );
  const smartHere = asProposal(smart("smart-ed25519.json"));
  const smartOther = asProposal(smart("varial-test-b.json"));
  const mixed = [
    independentRequests(smartHere)[0] as string,
    independentRequests(smartOther)[1] as string,
  ].map(askLine);
  assert.deepEqual(
    compareIndependent(smartHere, mixed)
      .checks.filter((c) => !c.ok)
      .map((c) => c.what),
    ["what is paid (token, payee, amount)"],
  );
});

test("a refusal by the checker is one failed row, and a check that disagrees gives one sentence to stop on", async () => {
  const p = asProposal(classic("5"));
  const refused = compareIndependent(p, ["error: nonsense", "-"]);
  assert.ok(refused.failed >= 1);
  assert.match(refused.checks[0]?.detail ?? "", /^the checker refused it: error: nonsense/);
  assert.equal(
    independentDisagreement(refused)?.startsWith("The independent check disagrees"),
    true,
  );
  assert.equal(independentDisagreement(compareIndependent(p, await answersFor(p))), undefined);
  assert.equal(independentDisagreement(independentNotRun("no checker")), undefined);
});

test("two lists of payments are described by how many agree or by the first place they differ", () => {
  assert.equal(
    paidDetail("a|b|1", "a|b|1"),
    "1 payment, the same token, payee and amount in both decodes",
  );
  assert.equal(
    paidDetail("a|b|1;c|d|2", "a|b|1;c|d|2"),
    "2 payments, the same token, payee and amount in both decodes",
  );
  assert.equal(
    paidDetail("a|b|1;c|d|2", "a|b|1;c|d|3"),
    "payment 2: the TypeScript decode reads c d 2, the Rust checker reads c d 3",
  );
});

/** A smart chunk whose entry is the one of a published vector: the recorded hashes are its own. */
function chunkOfVector(tag: string): Proposal {
  const file = JSON.parse(
    readFileSync(new URL("../../../contracts/digest-check/vectors.json", import.meta.url), "utf8"),
  ) as { vectors: { tags: string[]; input: { accountEntry: string } }[] };
  const v = file.vectors.find((x) => x.tags.includes(tag));
  assert.ok(v, tag);
  const base = smart("smart-ed25519.json");
  return asProposal({ ...base, accountEntry: v.input.accountEntry });
}

test("the order terms of a rule change are read by both programs and compared as a row of their own", async () => {
  for (const tag of ["order-add", "order-remove", "order-malformed-field-missing"]) {
    const p = chunkOfVector(tag);
    const answers = await answersFor(p);
    const rows = compareIndependent(p, answers).checks.filter((c) =>
      c.what.startsWith("standing order"),
    );
    assert.equal(rows.length, 1, tag);
    assert.equal(rows[0]?.ok, true, tag);
  }
  const p = chunkOfVector("order-add");
  const answers = [...(await answersFor(p))];
  answers[2] = (answers[2] as string).replace(/\|\d+\|\d+\|\d+\|-$/, "|1|1|1|-");
  const bad = compareIndependent(p, answers).checks.filter((c) =>
    c.what.startsWith("standing order"),
  );
  assert.equal(bad[0]?.ok, false);
  assert.match(bad[0]?.detail ?? "", /TypeScript decode reads add\|.*Rust checker reads add\|/);
  assert.match(independentDisagreement(compareIndependent(p, answers)) ?? "", /disagrees/);
});

test("a chunk that holds no order change adds no order row", async () => {
  const p = asProposal(smart("smart-ed25519.json"));
  const answers = await answersFor(p);
  assert.equal(answers[2], "-");
  assert.equal(
    compareIndependent(p, answers).checks.some((c) => c.what.startsWith("standing order")),
    false,
  );
});

test("the coverage line of a chunk names what the checker returned and what it did not read, never more", async () => {
  const p = asProposal(smart("smart-ed25519.json"));
  const report = compareIndependent(p, await answersFor(p));
  const none = independentCoverage(p, report, [{ lines: [], effects: [] }]);
  assert.equal(none.length, 1);
  assert.match(
    none[0] ?? "",
    /it recomputed and compared signature payload, digest every signer approves/,
  );
  assert.match(none[0] ?? "", /what is paid \(token, payee, amount\)/);
  assert.match(none[0] ?? "", /no governance change was found in this chunk/);
  assert.doesNotMatch(
    none[0] ?? "",
    /standing order/,
    "a row the checker did not return is not claimed",
  );

  const governed = independentCoverage(p, report, [
    {
      lines: [{ kind: "governance", text: "set threshold" }],
      effects: [{ kind: "set-threshold", ruleId: 2, policy: "C", threshold: 3 }],
    },
  ]);
  assert.match(
    governed[0] ?? "",
    /it did not read: governance change: threshold of rule 2, decoded by one implementation only, gated by the typed change id/,
  );

  const notRun = independentCoverage(p, independentNotRun("no wasm"), [{ lines: [] }]);
  assert.match(notRun[0] ?? "", /did not run: nothing in this chunk was recomputed by it/);

  const [head, ...rest] = report.checks;
  assert.ok(head);
  const wrong = { ...report, failed: 1, checks: [{ ...head, ok: false }, ...rest] };
  assert.match(
    independentCoverage(p, wrong, [{ lines: [] }])[0] ?? "",
    /it DISAGREES on signature payload/,
  );
});
