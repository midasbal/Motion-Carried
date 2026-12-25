import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assembleProposal,
  authDigest,
  buildClassicProposal,
  decodedPayments,
  governanceOfEntry,
  governanceOfTransaction,
  type IndependentReport,
  type Proposal,
  paymentsText,
  renderIndependent,
  type SmartProposal,
  signaturePayload,
  summarizeContexts,
  TESTNET,
  TESTNET_CONTRACTS,
  toHex,
} from "@motion-carried/core";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Memo,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  askChecker,
  classicRequest,
  currentSourceStamp,
  digestBinaryPath,
  digestRequest,
  entryRequest,
  independentCheck,
  paidClassicRequest,
  paidEntryRequest,
  refuseOnIndependent,
  repositoryRoot,
} from "./independent.js";

/**
 * The differential test: the Rust program and the TypeScript library must give identical answers on
 * every recorded proposal and on generated cases. It uses the checker only if it is already built
 * (`npm run digest:build`); `npm test` never builds Rust, so a missing or old toolchain cannot fail
 * the suite. Without the binary each test is reported as skipped with the reason, never as passed.
 * `cargo test` in contracts/ proves the same agreement on a recorded vector with no TypeScript.
 */
const bin = digestBinaryPath();
const skip = bin
  ? false
  : "the Rust digest checker is not built: run `npm run digest:build` to enable the differential tests";
if (!bin) console.log(`SKIP independent.test.ts: ${skip}`);
const pass = TESTNET.passphrase;

const randomAccount = (): string =>
  Math.random() < 0.5
    ? StrKey.encodeEd25519PublicKey(randomBytes(32))
    : StrKey.encodeContract(randomBytes(32));
const randomIds = (): number[] =>
  Array.from({ length: Math.floor(Math.random() * 5) }, () => Math.floor(Math.random() * 2 ** 32));

const sc = {
  addr: (a: string): xdr.ScVal => new Address(a).toScVal(),
  i128: (n: bigint): xdr.ScVal =>
    xdr.ScVal.scvI128(
      new xdr.Int128Parts({
        hi: xdr.Int64.fromString((n >> 64n).toString()),
        lo: xdr.Uint64.fromString((n & ((1n << 64n) - 1n)).toString()),
      }),
    ),
};

function invocation(depth: number): xdr.SorobanAuthorizedInvocation {
  const fn = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(StrKey.encodeContract(randomBytes(32))).toScAddress(),
      functionName: ["transfer", "batch_transfer", "add_signer"][
        Math.floor(Math.random() * 3)
      ] as string,
      args: [
        sc.addr(randomAccount()),
        sc.addr(randomAccount()),
        sc.i128(BigInt(Math.floor(Math.random() * 1e9))),
      ],
    }),
  );
  return new xdr.SorobanAuthorizedInvocation({
    function: fn,
    subInvocations:
      depth > 0
        ? [invocation(depth - 1), invocation(depth - 1)].slice(0, Math.floor(Math.random() * 3))
        : [],
  });
}

function entry(v2: boolean): { b64: string; expiry: number; account: string } {
  const expiry = Math.floor(Math.random() * 2 ** 31);
  const account = StrKey.encodeContract(randomBytes(32));
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(account).toScAddress(),
    nonce: xdr.Int64.fromString(String(BigInt(`0x${randomBytes(7).toString("hex")}`))),
    signatureExpirationLedger: expiry,
    signature: xdr.ScVal.scvVoid(),
  });
  const credentials = v2
    ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
    : xdr.SorobanCredentials.sorobanCredentialsAddress(creds);
  const e = new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: invocation(2) });
  return { b64: e.toXDR("base64"), expiry, account };
}

test("Rust and TypeScript agree on the digest of 300 generated preimages", { skip }, async () => {
  assert.ok(bin);
  const cases = Array.from({ length: 300 }, () => ({
    account: randomAccount(),
    ids: randomIds(),
    payload: randomBytes(32),
  }));
  const answers = await askChecker(
    bin,
    cases.map((c) => digestRequest(c.account, c.ids, toHex(c.payload))),
  );
  cases.forEach((c, i) => {
    assert.equal(answers[i], toHex(authDigest(c.account, c.ids, c.payload)), `case ${i}`);
  });
});

test("Rust and TypeScript agree on the signature payload and digest of generated authorization entries, both credential kinds, and the checker reads account, expiry and contexts out of the entry", {
  skip,
}, async () => {
  assert.ok(bin);
  const cases = Array.from({ length: 120 }, (_, i) => {
    const e = entry(i % 2 === 1);
    const n = summarizeContexts(xdr.SorobanAuthorizationEntry.fromXDR(e.b64, "base64")).length;
    return { ...e, ids: Array.from({ length: n }, () => Math.floor(Math.random() * 2 ** 32)) };
  });
  const answers = await askChecker(
    bin,
    cases.map((c) => entryRequest({ passphrase: pass, ruleIds: c.ids, accountEntry: c.b64 })),
  );
  cases.forEach((c, i) => {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(c.b64, "base64");
    const payload = signaturePayload(e, c.expiry, pass);
    const digest = authDigest(c.account, c.ids, payload);
    assert.equal(
      answers[i],
      `${toHex(payload)} ${toHex(digest)} ${c.account} ${c.expiry} ${c.ids.length}`,
      `case ${i} (${i % 2 === 1 ? "v2" : "v1"})`,
    );
  });
  // A wrong number of rule ids is refused by the checker, not guessed.
  const [wrong] = await askChecker(bin, [
    entryRequest({
      passphrase: pass,
      ruleIds: [],
      accountEntry: (cases[0] as { b64: string }).b64,
    }),
  ]);
  assert.match(wrong ?? "", /^error: .*authorization contexts/);
});

test("Rust and TypeScript agree on the hash of generated classic transactions", {
  skip,
}, async () => {
  assert.ok(bin);
  const cases = Array.from({ length: 60 }, (_, i) => {
    const source = Keypair.random().publicKey();
    const b = new TransactionBuilder(new Account(source, String(1 + i * 7919)), {
      fee: String(100 + i),
      networkPassphrase: i % 3 === 0 ? "Public Global Stellar Network ; September 2015" : pass,
    });
    for (let k = 0; k <= i % 4; k++) {
      b.addOperation(
        [
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: `${1 + k}.5`,
          }),
          Operation.bumpSequence({ bumpTo: String(k * 1000) }),
          Operation.manageData({ name: `k${k}`, value: "v" }),
          Operation.setOptions({ lowThreshold: k }),
        ][k % 4] as xdr.Operation,
      );
    }
    if (i % 2 === 0) b.addMemo(Memo.text(`memo ${i}`));
    const tx = b.setTimeout(3600 + i).build();
    return { tx, pass: i % 3 === 0 ? "Public Global Stellar Network ; September 2015" : pass };
  });
  const answers = await askChecker(
    bin,
    cases.map((c) => classicRequest(c.pass, c.tx.toEnvelope().toXDR("base64"))),
  );
  for (const [i, c] of cases.entries()) assert.equal(answers[i], toHex(c.tx.hash()), `case ${i}`);
});

test("Rust recomputes every recorded testnet proposal exactly as it was recorded", {
  skip,
}, async () => {
  assert.ok(bin);
  for (const name of ["smart-ed25519.json", "smart-delegated.json", "varial-test-b.json"]) {
    const p = JSON.parse(
      readFileSync(`${repositoryRoot}/packages/core/test-data/${name}`, "utf8"),
    ) as {
      account: string;
      ruleIds: number[];
      expiryLedger: number;
      accountEntry: string;
      payload: string;
      digest: string;
    };
    const [answer] = await askChecker(bin, [
      entryRequest({ passphrase: pass, ruleIds: p.ruleIds, accountEntry: p.accountEntry }),
    ]);
    assert.equal(
      answer,
      `${p.payload} ${p.digest} ${p.account} ${p.expiryLedger} ${p.ruleIds.length}`,
      name,
    );
  }
});

const G = (): string => StrKey.encodeEd25519PublicKey(randomBytes(32));
const C = (): string => StrKey.encodeContract(randomBytes(32));
const M = (): string => StrKey.encodeMed25519PublicKey(randomBytes(40));
const payee = (): string => {
  const kind = Math.floor(Math.random() * 3);
  return kind === 0 ? G() : kind === 1 ? C() : M();
};
const units = (): bigint =>
  BigInt(`0x${randomBytes(1 + Math.floor(Math.random() * 12)).toString("hex")}`) + 1n;

interface Call {
  readonly contract: string;
  readonly function: string;
  readonly args: readonly xdr.ScVal[];
}

/** A smart proposal assembled as drafting does, from an unsigned entry for a call and what is under it. */
function drafted(account: string, call: Call, subs: readonly Call[] = []): SmartProposal {
  const node = (c: Call, children: xdr.SorobanAuthorizedInvocation[] = []) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(c.contract).toScAddress(),
          functionName: c.function,
          args: [...c.args],
        }),
      ),
      subInvocations: children,
    });
  const e = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(account).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: node(
      call,
      subs.map((s) => node(s)),
    ),
  });
  return assembleProposal({
    network: TESTNET,
    account,
    wasmHash: TESTNET_CONTRACTS.accountWasmHash,
    call,
    entry: e,
    ruleIds: Array<number>(1 + subs.length).fill(1),
  });
}

const transferCall = (token: string, from: string, to: string, amount: bigint): Call => ({
  contract: token,
  function: "transfer",
  args: [sc.addr(from), sc.addr(to), sc.i128(amount)],
});

const paymentStruct = (to: string, amount: bigint): xdr.ScVal =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: sc.i128(amount) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("to"), val: sc.addr(to) }),
  ]);

/** A batch call for `declared`, authorizing `authorized` under it. */
function batch(
  declared: readonly (readonly [string, bigint])[],
  authorized: readonly (readonly [string, bigint])[] = declared,
): SmartProposal {
  const account = C();
  const token = C();
  return drafted(
    account,
    {
      contract: C(),
      function: "batch_transfer",
      args: [
        sc.addr(token),
        sc.addr(account),
        xdr.ScVal.scvVec(declared.map(([to, n]) => paymentStruct(to, n))),
      ],
    },
    authorized.map(([to, n]) => transferCall(token, account, to, n)),
  );
}

test("Rust and TypeScript read the same payments from generated transfers and batch payouts, also when the batch list and what it authorizes differ", {
  skip,
}, async () => {
  assert.ok(bin);
  const list = (n: number): [string, bigint][] =>
    Array.from({ length: n }, () => [payee(), units()]);
  const single = Array.from({ length: 30 }, () => {
    const account = C();
    return drafted(account, transferCall(C(), account, payee(), units()));
  });
  const batches = Array.from({ length: 20 }, (_, i) => batch(list(1 + (i % 6))));
  const first: [string, bigint] = [payee(), units()];
  const second: [string, bigint] = [payee(), units()];
  const declared = [first, second];
  const off = [
    batch(declared, [first, [second[0], second[1] + 1n]]),
    batch(declared, [first]),
    batch(declared, [...declared, [payee(), 5n]]),
  ];
  const cases = [...single, ...batches, ...off];
  const answers = await askChecker(
    bin,
    cases.map((p) => paidEntryRequest(p.accountEntry)),
  );
  cases.forEach((p, i) => {
    assert.equal(answers[i], paymentsText(decodedPayments(p)), `case ${i}`);
    assert.notEqual(answers[i], "-", `case ${i}`);
  });
});

test("Rust and TypeScript read the same payments from generated classic transactions", {
  skip,
}, async () => {
  assert.ok(bin);
  const issued = new Asset("USD", G());
  const long = new Asset("LONGCODE12", G());
  const cases = Array.from({ length: 30 }, (_, i) => {
    const operations = Array.from({ length: 1 + (i % 4) }, (_, k) =>
      (i + k) % 5 === 0
        ? Operation.createAccount({ destination: G(), startingBalance: `${2 + k}.25` })
        : Operation.payment({
            destination: k % 2 === 0 ? G() : M(),
            asset: [Asset.native(), issued, long][(i + k) % 3] as Asset,
            amount: `${1 + i}.${k}000001`,
          }),
    );
    return buildClassicProposal({
      account: G(),
      accountSequence: "100",
      operations,
      networkPassphrase: pass,
      maxTime: Math.floor(Date.now() / 1000) + 3600,
    });
  });
  const answers = await askChecker(
    bin,
    cases.map((p) => paidClassicRequest(p.txXdr)),
  );
  cases.forEach((p, i) => {
    assert.equal(answers[i], paymentsText(decodedPayments(p)), `case ${i}`);
  });
});

test("a decode that reads another payee or amount than the checker stops a signature", async () => {
  const stamp = currentSourceStamp() as string;
  const account = C();
  const smart = drafted(account, transferCall(C(), account, G(), 25_0000000n));
  const proposal = { chunks: [{ signable: smart }] } as unknown as Proposal;
  const hashes = [smart.payload, smart.digest, smart.account, smart.expiryLedger, 1].join(" ");
  const paid = paymentsText(decodedPayments(smart));
  const changes = governanceOfEntry(smart.accountEntry);
  const same = fakeChecker(stamp, [hashes, paid, "-", changes]);
  const other = fakeChecker(stamp, [
    hashes,
    paid.replace(/250000000$/, "2500000000"),
    "-",
    changes,
  ]);
  try {
    assert.equal((await independentCheck(proposal, same.bin)).failed, 0);
    const report = await independentCheck(proposal, other.bin);
    assert.equal(report.failed, 1);
    assert.match(report.checks.find((c) => !c.ok)?.detail ?? "", /payment 1: .*2500000000/);
    assert.throws(() => refuseOnIndependent(report, false), /Nothing was signed/);
  } finally {
    same.done();
    other.done();
  }
});

test("the checker refuses what it cannot read and does not stop", { skip }, async () => {
  assert.ok(bin);
  const answers = await askChecker(bin, [
    "digest nope - 00",
    "entry zz - AAAA",
    "classic 00 AAAA",
    "what is this",
    digestRequest(randomAccount(), [], toHex(randomBytes(32))),
  ]);
  assert.ok(answers.slice(0, 4).every((a) => a.startsWith("error: ")));
  assert.match(answers[4] ?? "", /^[0-9a-f]{64}$/);
});

test("TypeScript computes the recorded vectors that the Rust tests also assert", () => {
  // The same literals are in contracts/digest-check/src/lib.rs (`cargo test` asserts them there).
  const p = JSON.parse(
    readFileSync(`${repositoryRoot}/packages/core/test-data/smart-ed25519.json`, "utf8"),
  ) as { account: string; accountEntry: string; expiryLedger: number };
  const e = xdr.SorobanAuthorizationEntry.fromXDR(p.accountEntry, "base64");
  const payload = signaturePayload(e, p.expiryLedger, pass);
  assert.equal(p.account, "CANE2KKRBAG3B7GDOXKTZ7NQLQWFQWXRTKS7FRXGZ63Z6GNXI2XKEP63");
  assert.equal(toHex(payload), "f710d1b8de705fe5942903125dcb93a9068861f5ef7c2dba17bf1e8c93d6ed8b");
  assert.equal(
    toHex(authDigest(p.account, [0], payload)),
    "55cb7cf71898a3f997c36dcaf8558c4c15ab82f2245de21ec3fee4657c174a30",
  );
  const classic = JSON.parse(
    readFileSync(`${repositoryRoot}/packages/core/test-data/classic.json`, "utf8"),
  ) as { passphrase: string; proposals: { xdr: string }[] };
  const tx = TransactionBuilder.fromXDR(classic.proposals[0]?.xdr as string, classic.passphrase);
  assert.equal(
    toHex(tx.hash()),
    "74910a2106461ecd3acf588fdc0e16bc03addf9b863d5c99bd37c54a02dac5f8",
  );
});

/** A stand-in checker: answers `stamp` to the version line and the given lines to the rest. */
function fakeChecker(stamp: string, answers: string[]): { bin: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "carried-fake-checker-"));
  const bin = join(dir, "digest-check");
  const script = `#!/bin/sh\ni=0\nwhile IFS= read -r line; do\n  if [ "$line" = version ]; then echo ${stamp}; else\n    case $i in\n${answers.map((a, n) => `      ${n}) echo '${a}';;`).join("\n")}\n    esac\n    i=$((i+1))\n  fi\ndone\n`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A classic proposal that pays nothing, and its transaction hash. */
const classicProposal = (): { proposal: Proposal; hash: string; changes: string } => {
  const built = buildClassicProposal({
    account: Keypair.random().publicKey(),
    accountSequence: "100",
    operations: [Operation.bumpSequence({ bumpTo: "200" })],
    networkPassphrase: pass,
    maxTime: Math.floor(Date.now() / 1000) + 3600,
  });
  return {
    proposal: { chunks: [{ signable: built }] } as unknown as Proposal,
    hash: built.txHash,
    changes: governanceOfTransaction(built.txXdr),
  };
};

test("a checker built from other source than the repository's is refused as stale, not trusted", async () => {
  const stamp = currentSourceStamp();
  assert.match(stamp ?? "", /^[0-9a-f]{64}$/);
  const { proposal, hash, changes } = classicProposal();
  const old = fakeChecker("0".repeat(64), [hash, "-", changes]);
  const none = fakeChecker("not a stamp", [hash, "-", changes]);
  const good = fakeChecker(stamp as string, [hash, "-", changes]);
  try {
    const stale = await independentCheck(proposal, old.bin);
    assert.equal(stale.available, false);
    assert.match(stale.reason ?? "", /other source/);
    const unstamped = await independentCheck(proposal, none.bin);
    assert.equal(unstamped.available, false);
    assert.match(unstamped.reason ?? "", /older source/);
    const ok = await independentCheck(proposal, good.bin);
    assert.equal(ok.available, true);
    assert.equal(ok.failed, 0);
  } finally {
    old.done();
    none.done();
    good.done();
  }
});

test("a failed independent check never reaches a signature, and a required one that did not run does not either", async () => {
  const stamp = currentSourceStamp() as string;
  const { proposal, changes } = classicProposal();
  const liar = fakeChecker(stamp, ["cd".repeat(32), "-", changes]);
  try {
    const report = await independentCheck(proposal, liar.bin);
    assert.equal(report.available, true);
    assert.equal(report.failed, 1);
    assert.throws(() => refuseOnIndependent(report, false), /disagrees.*Nothing was signed/);
    assert.throws(() => refuseOnIndependent(report, true), /disagrees/);
  } finally {
    liar.done();
  }
  const absent = await independentCheck(proposal, undefined);
  assert.equal(absent.available, false);
  refuseOnIndependent(absent, false);
  assert.throws(() => refuseOnIndependent(absent, true), /--require-independent/);
});

test("a checker that never answers becomes a failed check within the time given", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "carried-checker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hung = join(dir, "hung-checker");
  writeFileSync(hung, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(hung, 0o700);
  const started = Date.now();
  await assert.rejects(askChecker(hung, ["version"], 0.3), /did not answer within 0.3 seconds/);
  assert.ok(Date.now() - started < 5000);
});

test("the source stamp is the hash of lib.rs, gov.rs, main.rs and wasm.rs, and is the one the shipped WebAssembly file records", async () => {
  const dir = `${repositoryRoot}/contracts/digest-check/src`;
  const hash = createHash("sha256");
  for (const f of ["lib.rs", "gov.rs", "main.rs", "wasm.rs"])
    hash.update(readFileSync(`${dir}/${f}`));
  assert.equal(currentSourceStamp(), hash.digest("hex"));
  const record = JSON.parse(
    readFileSync(`${repositoryRoot}/contracts/artifacts/digest_check.toolchain.json`, "utf8"),
  ) as { sourceStamp: string };
  assert.equal(currentSourceStamp(), record.sourceStamp);
});

test("a part the checker did not read stops a signature only when the check is required, and a disagreement always does", () => {
  const unread: IndependentReport = {
    available: true,
    failed: 0,
    unread: 1,
    checks: [
      {
        chunk: 0,
        what: "changes to the treasury",
        ok: false,
        unread: true,
        detail: "not read by the checker: upgrade on C",
      },
    ],
  };
  refuseOnIndependent(unread, false);
  assert.throws(
    () => refuseOnIndependent(unread, true),
    /--require-independent: .*did not read one part.*Nothing was signed/,
  );
  const both: IndependentReport = { ...unread, failed: 1 };
  assert.throws(() => refuseOnIndependent(both, false), /disagrees.*Nothing was signed/);
  assert.match(renderIndependent(unread).join("\n"), /1 part NOT READ[\s\S]*NOT READ not read by/);
  assert.match(renderIndependent(both).join("\n"), /1 MISMATCH/);
});
