import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { authDigest, signaturePayload, TESTNET, toHex } from "@motion-carried/core";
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
  digestBinaryPath,
  digestRequest,
  entryRequest,
  repositoryRoot,
} from "./independent.js";

/**
 * The differential test: the Rust program and the TypeScript library must give identical answers on
 * every recorded proposal and on generated cases. The binary is built on first use when a Rust
 * toolchain is present; without one the test says so and stops (it never passes silently).
 */
function binary(): string | undefined {
  const found = digestBinaryPath();
  if (found) return found;
  const probe = spawnSync("cargo", ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) return undefined;
  const build = spawnSync(
    "cargo",
    ["build", "--release", "--locked", "-p", "motion-carried-digest-check"],
    { cwd: `${repositoryRoot}/contracts`, encoding: "utf8", timeout: 240_000 },
  );
  assert.equal(build.status, 0, `the digest checker did not build:\n${build.stderr}`);
  return digestBinaryPath();
}

const bin = binary();
const skip = bin ? false : "no Rust toolchain: run `npm run digest:build` where cargo is installed";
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

function entry(v2: boolean): { b64: string; expiry: number } {
  const expiry = Math.floor(Math.random() * 2 ** 31);
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(StrKey.encodeContract(randomBytes(32))).toScAddress(),
    nonce: xdr.Int64.fromString(String(BigInt(`0x${randomBytes(7).toString("hex")}`))),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  const credentials = v2
    ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
    : xdr.SorobanCredentials.sorobanCredentialsAddress(creds);
  const e = new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: invocation(2) });
  return { b64: e.toXDR("base64"), expiry };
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
    assert.equal(
      answers[i],
      toHex(authDigest("preimage-v1", c.account, c.ids, c.payload)),
      `case ${i}`,
    );
  });
});

test("Rust and TypeScript agree on the signature payload and digest of generated authorization entries, both credential kinds", {
  skip,
}, async () => {
  assert.ok(bin);
  const cases = Array.from({ length: 120 }, (_, i) => ({
    ...entry(i % 2 === 1),
    account: randomAccount(),
    ids: randomIds(),
  }));
  const answers = await askChecker(
    bin,
    cases.map((c) =>
      entryRequest({
        passphrase: pass,
        account: c.account,
        ruleIds: c.ids,
        expiryLedger: c.expiry,
        accountEntry: c.b64,
      }),
    ),
  );
  cases.forEach((c, i) => {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(c.b64, "base64");
    const payload = signaturePayload(e, c.expiry, pass);
    const digest = authDigest("preimage-v1", c.account, c.ids, payload);
    assert.equal(
      answers[i],
      `${toHex(payload)} ${toHex(digest)}`,
      `case ${i} (${i % 2 === 1 ? "v2" : "v1"})`,
    );
  });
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
      entryRequest({
        passphrase: pass,
        account: p.account,
        ruleIds: p.ruleIds,
        expiryLedger: p.expiryLedger,
        accountEntry: p.accountEntry,
      }),
    ]);
    assert.equal(answer, `${p.payload} ${p.digest}`, name);
  }
});

test("the checker refuses what it cannot read and does not stop", { skip }, async () => {
  assert.ok(bin);
  const answers = await askChecker(bin, [
    "digest nope - 00",
    "entry zz x - 1 AAAA",
    "classic 00 AAAA",
    "what is this",
    digestRequest(randomAccount(), [], toHex(randomBytes(32))),
  ]);
  assert.ok(answers.slice(0, 4).every((a) => a.startsWith("error: ")));
  assert.match(answers[4] ?? "", /^[0-9a-f]{64}$/);
});
