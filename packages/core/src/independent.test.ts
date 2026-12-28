import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Asset, Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import type { DecodedLine } from "./accounts/decode.js";
import { assembleProposal, summarizeContexts } from "./accounts/proposal.js";
import { buildClassicProposal } from "./classic/proposal.js";
import { proposalFromFixture } from "./fixtures.js";
import {
  type AskChecker,
  CHECKER_SCOPE,
  type ChunkDecoder,
  compareGovernance,
  compareIndependent,
  DECODE_ROW,
  GOVERNANCE_ROW,
  independentCoverage,
  independentDisagreement,
  independentNotRead,
  independentNotRun,
  independentRequests,
  paidDetail,
  VERSION_REQUEST,
} from "./independent.js";
import { TESTNET } from "./network.js";
import { decodedLinesOf } from "./proposals/decoded.js";
import type { Proposal } from "./proposals/model.js";
import { TESTNET_CONTRACTS } from "./testnet-contracts.js";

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
    .checks.filter((c) => !c.ok && !c.unread)
    .map((c) => c.what);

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
        GOVERNANCE_ROW,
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
    ["transaction hash", GOVERNANCE_ROW, "what is paid (token, payee, amount)"],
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
      rows.every((r) => r === row || r === DECODE_ROW),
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
  assert.ok(rows.every((r) => r === "transaction hash" || r === DECODE_ROW));
});

test("a payee or an amount read differently by the two implementations fails on the payment row, and says where", async () => {
  // The checker reads the signed bytes of another proposal for its list of payments: the same
  // program, a different payee or amount than the TypeScript decode read from this one.
  const here = asProposal(classic("5", Keypair.random().publicKey()));
  const otherAmount = asProposal(classic("6"));
  const sameChunk = (a: Proposal, b: Proposal): string[] => {
    const asked = independentRequests(a);
    const other = independentRequests(b);
    return [asked[0] as string, other[1] as string, asked[2] as string].map(askLine);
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
    independentRequests(smartHere)[2] as string,
    independentRequests(smartHere)[3] as string,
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
  const refused = compareIndependent(p, ["error: nonsense", "-", "-"]);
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

/** A smart chunk whose entry is the one of a published vector, with the hashes of that entry as the product assembles them. */
function chunkOfVector(tag: string): Proposal {
  const file = JSON.parse(
    readFileSync(new URL("../../../contracts/digest-check/vectors.json", import.meta.url), "utf8"),
  ) as {
    vectors: {
      tags: string[];
      input: { accountEntry: string; ruleIds: number[] };
      expected: { account?: string };
    }[];
  };
  const v = file.vectors.find((x) => x.tags.includes(tag));
  assert.ok(v, tag);
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(v.input.accountEntry, "base64");
  const root = summarizeContexts(entry)[0];
  assert.ok(root && v.expected.account, tag);
  return asProposal(
    assembleProposal({
      network: TESTNET,
      account: v.expected.account,
      wasmHash: TESTNET_CONTRACTS.accountWasmHash,
      call: { contract: root.contract, function: root.function, args: root.args },
      entry,
      ruleIds: v.input.ruleIds,
    }),
  );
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
  const none = independentCoverage(p, report);
  assert.equal(none.length, 1);
  assert.match(
    none[0] ?? "",
    /it recomputed and compared signature payload, digest every signer approves/,
  );
  assert.match(none[0] ?? "", /what is paid \(token, payee, amount\)/);
  assert.match(none[0] ?? "", /changes to the treasury/);
  assert.doesNotMatch(none[0] ?? "", /no governance change was found/);
  assert.doesNotMatch(
    none[0] ?? "",
    /standing order rule changes/,
    "a row the checker did not return is not claimed",
  );

  // What the checker never covers is said plainly at the end of the line, in one sentence.
  assert.ok((none[0] ?? "").endsWith(`. ${CHECKER_SCOPE}`));
  assert.equal(
    CHECKER_SCOPE,
    "The checker does not read the sentences above and does not work out how an amount displays in a token's decimals.",
  );
  assert.doesNotMatch(none[0] ?? "", /how an amount reads/);

  const notRun = independentCoverage(p, independentNotRun("no wasm"));
  assert.match(notRun[0] ?? "", /did not run: nothing in this chunk was recomputed by it/);

  const [head, ...rest] = report.checks;
  assert.ok(head);
  const wrong = { ...report, failed: 1, checks: [{ ...head, ok: false }, ...rest] };
  assert.match(independentCoverage(p, wrong)[0] ?? "", /it DISAGREES on signature payload/);

  // A chunk the checker returned no reading of the changes for says so, and claims nothing about it.
  const short = compareIndependent(p, (await answersFor(p)).slice(0, 3));
  assert.equal(short.unread, 1);
  assert.equal(short.failed, 0);
  assert.match(
    independentCoverage(p, short)[0] ?? "",
    /it did not read changes to the treasury .*returned no reading/,
  );
});

test("the coverage line of an executed chunk says it was read again and what was compared, not that it was not read", async () => {
  const open = asProposal(smart("smart-ed25519.json"));
  const done = {
    ...open,
    chunks: open.chunks.map((c) => ({ ...c, state: "executed" as const })),
  } as typeof open;
  const report = compareIndependent(done, await answersFor(done));
  const line = independentCoverage(done, report)[0] ?? "";
  assert.match(line, /^already executed, nothing is left to sign or send/);
  assert.match(
    line,
    /signed bytes were still read again: it recomputed and compared signature payload/,
  );
  assert.doesNotMatch(line, /not read again/);
  assert.match(
    independentCoverage(done, independentNotRun("no wasm"))[0] ?? "",
    /^already executed.*the second implementation did not run: nothing in this chunk was recomputed by it/,
  );
});

test("a change to the treasury is read by both programs, compared as a row of its own, and agrees", async () => {
  for (const tag of [
    "add-signer-ed25519",
    "add-signers",
    "set-threshold",
    "set-limit",
    "standing-order-create",
    "standing-order-cancel",
    "add-rule-weighted-and-limit",
  ]) {
    const p = chunkOfVector(tag);
    const report = compareIndependent(p, await answersFor(p));
    const row = report.checks.find((c) => c.what === GOVERNANCE_ROW);
    assert.equal(row?.ok, true, `${tag}: ${row?.detail}`);
    assert.equal(row?.unread, undefined, tag);
    assert.match(row?.detail ?? "", /read the same in both decodes/, tag);
  }
});

test("a call the checker does not read is neither an agreement nor a disagreement, and stops nothing but the second check", async () => {
  for (const tag of [
    "unknown-function-on-account",
    "unknown-policy-contract-in-new-rule",
    "unknown-policy-contract-set-threshold",
    "malformed-threshold-parameters-extra-field",
  ]) {
    const p = chunkOfVector(tag);
    const report = compareIndependent(p, await answersFor(p));
    const row = report.checks.find((c) => c.what === GOVERNANCE_ROW);
    assert.equal(row?.ok, false, tag);
    assert.equal(row?.unread, true, tag);
    assert.match(row?.detail ?? "", /^not read by the checker: /, tag);
    assert.equal(report.unread, 1, tag);
    assert.equal(independentDisagreement(report), undefined, tag);
    assert.match(independentNotRead(report) ?? "", /did not read one part/, tag);
  }
});

test("a signer key or a threshold that differs between what a pool states and the bytes is read from the bytes, and a reading that differs is a disagreement", async () => {
  const honest = chunkOfVector("summary-differs-signer-key-honest");
  const forged = chunkOfVector("summary-differs-signer-key-forged");
  const honestAnswers = await answersFor(honest);
  const forgedAnswers = await answersFor(forged);
  assert.notEqual(honestAnswers[3], forgedAnswers[3]);
  // The checker is given the bytes of one entry and the proposal holds the other.
  for (const [mine, theirs] of [
    [honest, forgedAnswers],
    [forged, honestAnswers],
    [
      chunkOfVector("summary-differs-threshold-honest"),
      await answersFor(chunkOfVector("summary-differs-threshold-forged")),
    ],
  ] as const) {
    const report = compareIndependent(mine, theirs);
    const row = report.checks.find((c) => c.what === GOVERNANCE_ROW);
    assert.equal(row?.ok, false);
    assert.equal(row?.unread, undefined);
    assert.match(
      row?.detail ?? "",
      /^change 1: the TypeScript decode reads .*, the Rust checker reads /,
    );
    assert.match(independentDisagreement(report) ?? "", /disagrees/);
    assert.equal(independentNotRead(report), undefined, "a disagreement is never a not-read");
  }
});

test("two readings of a chunk's changes are compared item by item", () => {
  const same = "add-signer|1|del:G";
  assert.deepEqual(compareGovernance("-", "-"), {
    ok: true,
    unread: false,
    detail: "no call or operation besides payments, in both decodes",
  });
  assert.equal(compareGovernance(same, same).ok, true);
  const unread = compareGovernance("notread|C|f", "notread|C|f");
  assert.equal(unread.unread, true);
  assert.equal(compareGovernance(same, "notread|C|f").unread, true, "a part only one program read");
  assert.equal(
    compareGovernance("notread|C|f", same).ok,
    false,
    "read by the checker, not by the decode",
  );
  assert.equal(compareGovernance("notread|C|f", same).unread, false);
  assert.equal(compareGovernance(same, "-").ok, false);
  assert.match(compareGovernance(same, "-").detail, /reads 1 change, the Rust checker reads 0/);
  assert.equal(compareGovernance("error: x", same).ok, false);
  assert.equal(compareGovernance(same, "error: x").ok, false);
  assert.match(compareGovernance("a|1;b|2", "a|1;b|3").detail, /^change 2: /);
  assert.equal(
    compareGovernance("a|1;notread|C|f", "a|2;notread|C|f").unread,
    false,
    "a disagreement is not hidden by a part not read",
  );
});

/** A smart chunk of a published vector whose governance line starts with `prefix`. */
function chunkReading(prefix: string): Proposal {
  const file = JSON.parse(
    readFileSync(new URL("../../../contracts/digest-check/vectors.json", import.meta.url), "utf8"),
  ) as {
    vectors: {
      kind: string;
      tags: string[];
      input: { accountEntry: string; ruleIds: number[] };
      expected: { account?: string; governance?: string };
    }[];
  };
  const v = file.vectors.find(
    (x) =>
      x.kind === "smart" &&
      x.expected.account !== undefined &&
      x.expected.governance?.startsWith(prefix) &&
      !x.expected.governance.includes(";"),
  );
  assert.ok(v, prefix);
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(v.input.accountEntry, "base64");
  const root = summarizeContexts(entry)[0];
  assert.ok(root && v.expected.account, prefix);
  return asProposal(
    assembleProposal({
      network: TESTNET,
      account: v.expected.account,
      wasmHash: TESTNET_CONTRACTS.accountWasmHash,
      call: { contract: root.contract, function: root.function, args: root.args },
      entry,
      ruleIds: v.input.ruleIds,
    }),
  );
}

/** The decode of every chunk, with one line changed the way a wrong decode would write it. */
const decodedWith =
  (change: (l: DecodedLine) => DecodedLine): ChunkDecoder =>
  (signable) =>
    decodedLinesOf(signable).map(change);

test("a decode that shows another threshold or another signer than the bytes carry disagrees, and nothing may go past it", async () => {
  const threshold = chunkReading("set-threshold|");
  const answers = await answersFor(threshold);
  const honest = compareIndependent(threshold, answers);
  assert.equal(honest.failed, 0, "the decode as it is agrees with the checker");
  assert.equal(honest.unread ?? 0, 0);
  const wrong = compareIndependent(
    threshold,
    answers,
    decodedWith((l) =>
      l.change?.kind === "set-threshold"
        ? { ...l, change: { ...l.change, threshold: l.change.threshold + 1 } }
        : l,
    ),
  );
  assert.deepEqual(
    wrong.checks.filter((c) => !c.ok).map((c) => c.what),
    [GOVERNANCE_ROW],
  );
  assert.match(
    wrong.checks.find((c) => !c.ok)?.detail ?? "",
    /the TypeScript decode reads set-threshold .*the Rust checker reads set-threshold/,
  );
  assert.ok(independentDisagreement(wrong), "the check stops a signature");
  assert.equal(
    independentNotRead(wrong),
    undefined,
    "and it is not a part that was merely not read",
  );

  const added = chunkReading("add-signer|");
  const addedAnswers = await answersFor(added);
  assert.equal(compareIndependent(added, addedAnswers).failed, 0);
  const otherKey = compareIndependent(
    added,
    addedAnswers,
    decodedWith((l) =>
      l.change?.kind === "add-signer"
        ? {
            ...l,
            change: {
              ...l.change,
              signer: { kind: "delegated", address: Keypair.random().publicKey() },
            },
          }
        : l,
    ),
  );
  assert.deepEqual(
    otherKey.checks.filter((c) => !c.ok).map((c) => c.what),
    [GOVERNANCE_ROW],
  );
  assert.ok(independentDisagreement(otherKey));
});

test("a decode that shows another payee or amount than the bytes carry disagrees on the payment row", async () => {
  const p = asProposal(smart("smart-ed25519.json"));
  const answers = await answersFor(p);
  assert.equal(compareIndependent(p, answers).failed, 0);
  const amount = compareIndependent(
    p,
    answers,
    decodedWith((l) => (l.pays ? { ...l, pays: { ...l.pays, amount: "1" } } : l)),
  );
  assert.deepEqual(
    amount.checks.filter((c) => !c.ok).map((c) => c.what),
    ["what is paid (token, payee, amount)"],
  );
  assert.ok(independentDisagreement(amount));
  const payee = compareIndependent(
    p,
    answers,
    decodedWith((l) =>
      l.pays ? { ...l, pays: { ...l.pays, payee: Keypair.random().publicKey() } } : l,
    ),
  );
  assert.deepEqual(
    payee.checks.filter((c) => !c.ok).map((c) => c.what),
    ["what is paid (token, payee, amount)"],
  );
});

test("a decode that cannot be made is one failed row, not a quiet pass", async () => {
  const p = asProposal(smart("smart-ed25519.json"));
  const answers = await answersFor(p);
  const report = compareIndependent(p, answers, () => {
    throw new Error("no decode");
  });
  assert.deepEqual(
    report.checks.filter((c) => !c.ok).map((c) => c.what),
    [DECODE_ROW],
  );
  assert.ok(independentDisagreement(report));
});
