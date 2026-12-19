import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { parseArgs, refuseSecrets, UsageError } from "./args.js";

const options = {
  treasury: { type: "string", help: "" },
  payee: { type: "list", help: "" },
  rule: { type: "number", help: "" },
  yes: { type: "boolean", short: "y", help: "" },
} as const;

test("options, lists, numbers, booleans, short flags and positionals parse", () => {
  const p = parseArgs(
    ["smart", "--treasury", "CABC", "--payee=A:1", "--payee", "B:2", "--rule", "3", "-y", "extra"],
    options,
  );
  assert.deepEqual(p.positionals, ["smart", "extra"]);
  assert.equal(p.options.treasury, "CABC");
  assert.deepEqual(p.options.payee, ["A:1", "B:2"]);
  assert.equal(p.options.rule, 3);
  assert.equal(p.options.yes, true);
});

test("a missing value, an unknown option and a bad number are usage errors", () => {
  assert.throws(() => parseArgs(["--treasury"], options), UsageError);
  assert.throws(() => parseArgs(["--treasury", "--yes"], options), /needs a value/);
  assert.throws(() => parseArgs(["--nope"], options), /Unknown option/);
  assert.throws(() => parseArgs(["--rule", "x"], options), /needs a number/);
  assert.throws(() => parseArgs(["--yes=1"], options), /takes no value/);
});

test("a secret is never taken from an argument, however it is spelled", () => {
  const seed = Keypair.random().secret();
  for (const name of [
    "secret",
    "secret-key",
    "secretkey",
    "seed",
    "private-key",
    "mnemonic",
    "passphrase",
    "password",
  ]) {
    assert.throws(() => refuseSecrets([`--${name}`, "x"]), /on purpose/, name);
    assert.throws(() => refuseSecrets([`--${name}=x`]), /on purpose/, name);
  }
  assert.throws(() => refuseSecrets([seed]), /looks like a secret key/);
  assert.throws(() => refuseSecrets([`${seed}:1`]), /looks like a secret key/);
  assert.throws(
    () => refuseSecrets([`X${seed}`]),
    /looks like a secret key/,
    "a capital letter glued in front",
  );
  assert.throws(() => refuseSecrets([`${seed}ABC`]), /looks like a secret key/, "and behind");
  // A pasted transaction whose base64 only fits the shape of a seed is not a key.
  refuseSecrets([`S${"AAAAAAAAAAF".padEnd(55, "A")}`]);
  assert.throws(() => parseArgs(["--treasury", seed], options), /looks like a secret key/);
  assert.throws(() => parseArgs([`--treasury=${seed}`], options), /looks like a secret key/);
  // A public key or a transaction id is not mistaken for one.
  refuseSecrets(["GBK3LS27MBDF2CWLSUDPI3GFOGXYPB3MERL2EHUOQ2K7UJJXNYPNBUJ6", "a".repeat(64)]);
});

test("-- ends option parsing", () => {
  const p = parseArgs(["--", "--treasury", "x"], options);
  assert.deepEqual(p.positionals, ["--treasury", "x"]);
});
