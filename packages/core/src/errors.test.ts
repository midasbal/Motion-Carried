import assert from "node:assert/strict";
import { test } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import { contractErrorFromEvents, explainError } from "./errors.js";

test("contract error codes seen on testnet are explained", () => {
  for (const code of [3000, 3002, 3014, 3016, 3202, 3227]) {
    const e = explainError(`HostError: Error(Contract, #${code})\n\nEvent log (newest first):`);
    assert.equal(e.kind, "contract");
    assert.equal(e.code, code);
    assert.notEqual(e.name, "Unknown");
  }
  assert.match(explainError("Error(Contract, #3202)").message, /threshold/i);
  assert.match(explainError("Error(Contract, #3016)").message, /not part of any selected rule/);
  assert.equal(explainError("Error(Contract, #3227)").origin, "spending limit policy");
});

test("host errors and unknown codes are handled", () => {
  assert.equal(explainError("Error(Auth, InvalidAction)").kind, "host");
  assert.match(explainError("Error(Auth, ExistingValue)").message, /already used/);
  assert.match(explainError("Error(Object, InvalidInput)").message, /order|duplicate/);
  assert.equal(explainError("Error(Contract, #99999)").name, "Unknown");
  assert.equal(explainError("something else\nmore").kind, "unknown");
});

test("the contract code inside a failed authorization is read from the diagnostic events", () => {
  // A diagnostic event as the network encodes it: not in a successful call, no contract id,
  // type diagnostic (2), body v0 with the topics ["error", Error(Contract, 3221)] and void data.
  const int = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    return b;
  };
  const topics = [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(3221))];
  const raw = Buffer.concat([
    int(0), // in_successful_contract_call = false
    int(0), // extension point
    int(0), // no contract id
    int(2), // event type diagnostic
    int(0), // body version
    int(topics.length),
    ...topics.map((x) => x.toXDR()),
    xdr.ScVal.scvVoid().toXDR(),
  ]);
  const event = xdr.DiagnosticEvent.fromXDR(raw);
  const text = contractErrorFromEvents([event]);
  assert.equal(text, "Error(Contract, #3221)");
  assert.equal(explainError(text ?? "").name, "SpendingLimitExceeded");
  assert.equal(contractErrorFromEvents([]), undefined);
});
