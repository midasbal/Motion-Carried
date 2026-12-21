import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, Networks, Transaction } from "@stellar/stellar-sdk";
import {
  buildClassicCreateTransaction,
  type ClassicCreateCurrent,
  type ClassicCreateInput,
  ClassicCreateRefused,
  classicCreateSteps,
  planClassicCreate,
  strictMajority,
} from "./multisig.js";

const G = (): string => Keypair.random().publicKey();
const XLM = 10_000_000n;

function current(
  account: string,
  over: Partial<ClassicCreateCurrent> & { master?: number; high?: number } = {},
): ClassicCreateCurrent {
  return {
    info: {
      id: account,
      sequence: "100",
      signers: [{ key: account, weight: over.master ?? 1, type: "ed25519_public_key" }],
      thresholds: { low: 0, medium: 0, high: over.high ?? 0 },
    },
    balanceStroops: over.balanceStroops ?? 100n * XLM,
    subentries: over.subentries ?? 0,
    numSponsoring: over.numSponsoring ?? 0,
    numSponsored: over.numSponsored ?? 0,
    sellingLiabilitiesStroops: over.sellingLiabilitiesStroops ?? 0n,
  };
}

const three = (account: string): ClassicCreateInput => ({
  account,
  signers: [
    { key: G(), weight: 1, label: "ana" },
    { key: G(), weight: 1 },
    { key: G(), weight: 1 },
  ],
});

const refuses = (fn: () => unknown, re: RegExp): void =>
  assert.throws(fn, (e) => e instanceof ClassicCreateRefused && re.test(e.message));

test("defaults: medium and high are a strict majority, low follows medium, master weight 0", () => {
  const account = G();
  const plan = planClassicCreate(three(account), current(account));
  assert.deepEqual(plan.thresholds, { low: 2, medium: 2, high: 2 });
  assert.equal(plan.masterWeight, 0);
  assert.equal(plan.totalWeight, 3);
  assert.equal(strictMajority(4), 3);
  assert.equal(strictMajority(5), 3);
  // Nobody loses power to one key: losing any one of three leaves two.
  assert.deepEqual(
    plan.categories.map((c) => c.lossBreaks.length),
    [0, 0, 0],
  );
  assert.equal(plan.findings.filter((f) => f.severity === "critical").length, 0);
  assert.match(plan.lines.join("\n"), new RegExp(account));
  assert.match(plan.lines.join("\n"), /can no longer sign/);
});

test("signers are added first and one final operation sets weight and thresholds", () => {
  const account = G();
  const input = three(account);
  const plan = planClassicCreate(input, current(account));
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ["add-signer", "add-signer", "add-signer", "set-authority"],
  );
  const last = plan.steps.at(-1);
  assert.deepEqual(last, {
    kind: "set-authority",
    masterWeight: 0,
    low: 2,
    medium: 2,
    high: 2,
  });
  const tx = buildClassicCreateTransaction(plan, {
    sequence: "100",
    networkPassphrase: Networks.TESTNET,
    baseFee: "100",
  });
  assert.ok(tx instanceof Transaction);
  assert.equal((tx as Transaction).operations.length, 4);
  assert.equal(tx.source, account);
  assert.deepEqual(
    (tx as Transaction).operations.map((o) => o.type),
    ["setOptions", "setOptions", "setOptions", "setOptions"],
  );
  assert.equal(classicCreateSteps([], 1, { low: 1, medium: 1, high: 1 }).length, 1);
});

test("a threshold above the total weight is refused with the consequence", () => {
  const account = G();
  refuses(
    () => planClassicCreate({ ...three(account), high: 4 }, current(account)),
    /high threshold 4 is above the total weight.*never be changed/s,
  );
  refuses(
    () => planClassicCreate({ ...three(account), medium: 9 }, current(account)),
    /medium threshold 9 is above.*no payment/s,
  );
  refuses(
    () => planClassicCreate({ ...three(account), low: 7 }, current(account)),
    /low threshold 7 is above/,
  );
});

test("out-of-range weights and thresholds are refused", () => {
  const account = G();
  const base = three(account);
  refuses(
    () => planClassicCreate({ ...base, signers: [{ key: G(), weight: 0 }] }, current(account)),
    /1 to 255/,
  );
  refuses(
    () => planClassicCreate({ ...base, signers: [{ key: G(), weight: 256 }] }, current(account)),
    /1 to 255/,
  );
  refuses(() => planClassicCreate({ ...base, masterWeight: 300 }, current(account)), /0 to 255/);
  refuses(() => planClassicCreate({ ...base, medium: 0 }, current(account)), /1 to 255/);
  refuses(() => planClassicCreate({ ...base, high: 1.5 }, current(account)), /whole number/);
  refuses(() => planClassicCreate({ ...base, low: -1 }, current(account)), /whole number/);
});

test("signer list problems: none, repeats, the account's own key, a bad address, too many", () => {
  const account = G();
  const k = G();
  refuses(
    () => planClassicCreate({ account, signers: [] }, current(account)),
    /No signer was given/,
  );
  refuses(
    () =>
      planClassicCreate(
        {
          account,
          signers: [
            { key: k, weight: 1 },
            { key: k, weight: 1 },
          ],
        },
        current(account),
      ),
    /listed twice/,
  );
  refuses(
    () => planClassicCreate({ account, signers: [{ key: account, weight: 1 }] }, current(account)),
    /--master-weight/,
  );
  refuses(
    () => planClassicCreate({ account, signers: [{ key: "GNOPE", weight: 1 }] }, current(account)),
    /not a G address/,
  );
  // The limit is 20 signers besides the account's own key, which is not one of them.
  const many = Array.from({ length: 20 }, () => ({ key: G(), weight: 1 }));
  assert.equal(
    planClassicCreate({ account, signers: many, masterWeight: 1 }, current(account)).signers.length,
    21,
  );
  refuses(
    () =>
      planClassicCreate({ account, signers: [...many, { key: G(), weight: 1 }] }, current(account)),
    /at most 20 signers besides/,
  );
});

test("no one could sign: master weight 0 and no signer", () => {
  const account = G();
  refuses(
    () => planClassicCreate({ account, signers: [], masterWeight: 0 }, current(account)),
    /nobody would be able to sign/,
  );
});

test("one key of the plan carries a critical finding: a single signer, a threshold equal to the number of keys", () => {
  const account = G();
  const one = planClassicCreate({ account, signers: [{ key: G(), weight: 1 }] }, current(account));
  assert.ok(
    one.findings.some((f) => f.code === "one-key-from-lockout" && f.severity === "critical"),
  );
  assert.match(
    one.findings.find((f) => f.code === "one-key-from-lockout")?.message ?? "",
    /only signer/,
  );
  // Two keys, medium 1 and high 2 (the default high for weight 2 is 2): losing either breaks high.
  const two = planClassicCreate(
    {
      account,
      signers: [
        { key: G(), weight: 1 },
        { key: G(), weight: 1 },
      ],
    },
    current(account),
  );
  assert.ok(
    two.findings.some((f) => f.code === "one-key-from-lockout" && f.severity === "critical"),
  );
  assert.ok(two.findings.some((f) => f.code === "one-key-stops-payments"));
  // Three keys at 2 of 3: no loss finding.
  const ok = planClassicCreate(three(account), current(account));
  assert.ok(
    !ok.findings.some(
      (f) => f.code === "one-key-from-lockout" || f.code === "one-key-stops-payments",
    ),
  );
});

test("a single key that meets a threshold alone is reported from the check", () => {
  const account = G();
  const plan = planClassicCreate(
    {
      account,
      signers: [
        { key: G(), weight: 5 },
        { key: G(), weight: 1 },
        { key: G(), weight: 1 },
      ],
      medium: 2,
      high: 3,
    },
    current(account),
  );
  assert.ok(
    plan.findings.some((f) => f.code === "single-key-controls" && f.severity === "critical"),
  );
});

test("a low threshold of 1 on purpose is allowed and reported as the cancel risk", () => {
  const account = G();
  const plan = planClassicCreate({ ...three(account), low: 1 }, current(account));
  assert.equal(plan.thresholds.low, 1);
  assert.ok(plan.findings.some((f) => f.code === "one-key-can-invalidate"));
});

test("keeping the account's own key counts toward the total and the signer limit", () => {
  const account = G();
  const plan = planClassicCreate({ ...three(account), masterWeight: 1 }, current(account));
  assert.equal(plan.totalWeight, 4);
  // Four equal keys: changes need more than payments, and one lost key stops neither.
  assert.deepEqual(plan.thresholds, { low: 2, medium: 2, high: 3 });
  assert.ok(plan.categories.every((c) => c.lossBreaks.length === 0));
  assert.ok(!plan.findings.some((f) => f.code === "three-signers"));
  const three3 = planClassicCreate(three(account), current(account));
  const note = three3.findings.find((f) => f.code === "three-signers")?.message ?? "";
  assert.match(note, /not both\. As planned it needs no more than a payment/);
  assert.match(
    note,
    /A fourth signer, a backup key kept offline.*govern classic ADDRESS --add-signer/,
  );
  assert.ok(plan.signers.some((s) => s.master && s.weight === 1));
  assert.ok(plan.findings.some((f) => f.code === "master-key-active"));
});

test("the account must be a plain single-key account whose key can change signers", () => {
  const account = G();
  const withOthers: ClassicCreateCurrent = {
    ...current(account),
    info: {
      ...current(account).info,
      signers: [
        { key: account, weight: 1, type: "ed25519_public_key" },
        { key: G(), weight: 1, type: "ed25519_public_key" },
      ],
    },
  };
  refuses(
    () => planClassicCreate(three(account), withOthers),
    /not a single-key account.*govern classic/s,
  );
  refuses(
    () => planClassicCreate(three(account), current(account, { master: 1, high: 2 })),
    /cannot make this change/,
  );
  refuses(() => planClassicCreate(three(account), current(G())), /not the account to change/);
  refuses(
    () => planClassicCreate({ ...three("GBAD"), account: "GBAD" }, current("GBAD")),
    /not a G address/,
  );
});

test("the reserve and the fee must be covered before anything is sent", () => {
  const account = G();
  // 3 signers: (2 + 0 + 3) * 0.5 = 2.5 XLM reserve, plus 4 operations at 100 stroops.
  refuses(
    () => planClassicCreate(three(account), current(account, { balanceStroops: 2n * XLM })),
    /must keep at least 2\.5 XLM as reserve.*Fund it with at least/s,
  );
  const ok = planClassicCreate(three(account), current(account, { balanceStroops: 26_000_000n }));
  assert.equal(ok.reserveNeededStroops, 15_000_000n);
  // Existing subentries and selling liabilities count.
  refuses(
    () =>
      planClassicCreate(
        three(account),
        current(account, { balanceStroops: 100n * XLM, sellingLiabilitiesStroops: 99n * XLM }),
      ),
    /must keep at least/,
  );
  refuses(
    () =>
      planClassicCreate(
        three(account),
        current(account, { balanceStroops: 3n * XLM, subentries: 2 }),
      ),
    /must keep at least 3\.5 XLM/,
  );
});
