import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import type { ClassicAccountInfo } from "./threshold.js";
import { renderXray, smallestGroup, xrayAccount } from "./xray.js";

const G = (): string => Keypair.random().publicKey();
const ED = "ed25519_public_key";

function account(
  weights: { key?: string; weight: number; type?: string }[],
  t: [number, number, number],
  id = G(),
): ClassicAccountInfo {
  return {
    id,
    signers: weights.map((w) => ({ key: w.key ?? G(), weight: w.weight, type: w.type ?? ED })),
    thresholds: { low: t[0], medium: t[1], high: t[2] },
  };
}
const codes = (info: ClassicAccountInfo, exists?: Record<string, boolean>): string[] =>
  xrayAccount(info, exists).findings.map((f) => f.code);

test("a clean 2 of 3 account has only the sequence note", () => {
  const info = account(
    [{ weight: 1 }, { weight: 1 }, { weight: 1 }, { key: "", weight: 0 }],
    [1, 2, 2],
    "GACCOUNT",
  );
  const r = xrayAccount({ ...info, signers: info.signers.filter((s) => s.key !== "") });
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ["one-key-can-invalidate"],
  );
  assert.equal(r.findings[0]?.severity, "warning");
  assert.equal(r.totalWeight, 3);
  assert.deepEqual(
    r.categories.map((c) => c.smallest.length),
    [1, 2, 2],
  );
});

test("one key alone meets a threshold: critical for medium and high, only a note for low", () => {
  const big = G();
  const info = account([{ key: big, weight: 3 }, { weight: 1 }, { weight: 1 }], [1, 2, 3]);
  const r = xrayAccount(info);
  const alone = r.findings.filter((f) => f.code === "single-key-controls");
  assert.equal(alone.length, 2);
  assert.deepEqual(
    alone.map((f) => f.severity),
    ["critical", "critical"],
  );
  assert.match(alone[0]?.message ?? "", /weight 3\) meets the medium threshold of 2 alone/);
});

test("the master key with weight next to other signers is flagged, and critical when it reaches medium or high", () => {
  const id = G();
  const weak = {
    ...account([{ weight: 1 }, { weight: 1 }], [1, 2, 2], id),
    signers: [
      { key: id, weight: 1, type: ED },
      { key: G(), weight: 1, type: ED },
      { key: G(), weight: 1, type: ED },
    ],
  };
  const w = xrayAccount(weak).findings.find((f) => f.code === "master-key-active");
  assert.equal(w?.severity, "warning");
  const strong = { ...weak, signers: [{ key: id, weight: 2, type: ED }, ...weak.signers.slice(1)] };
  const s = xrayAccount(strong).findings.find((f) => f.code === "master-key-active");
  assert.equal(s?.severity, "critical");
  assert.match(s?.message ?? "", /enough alone for low, medium and high/);
  const solo = { ...weak, signers: [{ key: id, weight: 1, type: ED }] };
  assert.equal(codes(solo).includes("single-key-account"), true);
});

test("total weight below a threshold: the signers can never change, or a category can never be signed", () => {
  const stuck = account([{ weight: 1 }, { weight: 1 }], [1, 2, 3]);
  const r = xrayAccount(stuck);
  const f = r.findings.find((x) => x.code === "signers-cannot-change");
  assert.equal(f?.severity, "warning");
  assert.match(f?.message ?? "", /weigh 2 and the high threshold is 3/);
  const locked = account([{ weight: 1 }], [1, 2, 2]);
  assert.deepEqual(
    codes(locked).filter((c) => c === "locked-category" || c === "signers-cannot-change"),
    ["locked-category", "signers-cannot-change"],
  );
  assert.deepEqual(codes(account([{ weight: 0 }], [0, 0, 0])).includes("no-signers"), true);
  assert.equal(
    codes(account([{ weight: 3 }, { weight: 2 }], [1, 3, 5])).includes("signers-cannot-change"),
    false,
  );
});

test("a signer without an account is a note, only when existence was checked", () => {
  const gone = G();
  const info = account([{ key: gone, weight: 1 }, { weight: 1 }], [1, 2, 2]);
  assert.equal(codes(info).includes("signer-without-account"), false);
  const r = xrayAccount(info, { [gone]: false });
  assert.equal(r.findings.find((f) => f.code === "signer-without-account")?.severity, "info");
  assert.equal(codes(info, { [gone]: true }).includes("signer-without-account"), false);
});

test("hash and pre-authorized signers are named; the low threshold decides who can consume a sequence number", () => {
  const info = account(
    [{ weight: 1, type: "sha256_hash" }, { weight: 1, type: "preauth_tx" }, { weight: 2 }],
    [2, 3, 4],
  );
  const c = codes(info);
  assert.ok(c.includes("preimage-signer"));
  assert.ok(c.includes("preauth-signer"));
  const one = xrayAccount(
    account([{ weight: 2 }, { weight: 1 }, { weight: 1 }], [2, 3, 4]),
  ).findings.find((f) => f.code === "one-key-can-invalidate");
  assert.equal(one?.severity, "warning");
  assert.match(one?.message ?? "", /One signer .*weight 2/);
  const zero = xrayAccount(account([{ weight: 1 }, { weight: 1 }], [0, 2, 2])).findings.find(
    (f) => f.code === "one-key-can-invalidate",
  );
  assert.match(zero?.message ?? "", /low threshold is 0/);
});

test("smallestGroup is exact: heaviest first, empty when the total is short", () => {
  const s = (w: number) => ({ key: String(w), weight: w, type: ED, master: false });
  assert.deepEqual(
    smallestGroup([s(1), s(3), s(2)], 5).map((x) => x.weight),
    [3, 2],
  );
  assert.deepEqual(smallestGroup([s(1), s(1)], 3), []);
  assert.deepEqual(smallestGroup([s(1)], 0), []);
  assert.match(renderXray(xrayAccount(account([{ weight: 1 }], [1, 1, 1]))), /Findings:/);
});
