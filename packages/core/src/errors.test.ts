import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey, xdr } from "@stellar/stellar-sdk";
import {
  contractCodeOf,
  contractErrorFromEvents,
  contractErrorSite,
  explainError,
} from "./errors.js";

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

/** A diagnostic event with the error topics of a failure, optionally logged inside a contract's frame. */
function errorEvent(code: number, contract?: Buffer): xdr.DiagnosticEvent {
  const int = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    return b;
  };
  const topics = [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))];
  return xdr.DiagnosticEvent.fromXDR(
    Buffer.concat([
      int(0),
      int(0),
      ...(contract ? [int(1), contract] : [int(0)]),
      int(2),
      int(0),
      int(topics.length),
      ...topics.map((x) => x.toXDR()),
      xdr.ScVal.scvVoid().toXDR(),
    ]),
  );
}

test("the innermost contract error is the first one raised, and a later replacement does not hide it", () => {
  const events = [errorEvent(3114), errorEvent(3003), errorEvent(3002)];
  assert.equal(contractErrorFromEvents(events), "Error(Contract, #3114)");
  assert.equal(contractErrorSite(events)?.code, 3114);
});

test("batch contract codes are named only when the raising contract is a known batch contract", () => {
  const raw = Buffer.alloc(32, 9);
  const batch = StrKey.encodeContract(raw);
  const text = contractErrorFromEvents([errorEvent(3, raw)]) ?? "";
  assert.equal(text, `Error(Contract, #3) raised by ${batch}`);
  assert.equal(contractCodeOf(text), 3);
  const named = explainError(text, { batchContracts: [batch] });
  assert.equal(named.name, "InvalidAmount");
  assert.equal(named.origin, "batch payout contract");
  // Without knowing the contract, the code is not claimed as a batch code, only mentioned.
  const hedged = explainError(text);
  assert.equal(hedged.name, "Unknown");
  assert.match(hedged.message, /Check that the contract is the treasury's batch contract/);
  assert.equal(explainError("Error(Contract, #3)").name, "Unknown");
  // Codes above 3000 are never taken for batch codes.
  assert.equal(explainError(`Error(Contract, #3202) raised by ${batch}`).name, "NotAllowed");
});

test("a contract error code is matched exactly", () => {
  assert.equal(contractCodeOf("Error(Contract, #30001)"), 30001);
  assert.equal(contractCodeOf("Error(Contract, #3000)"), 3000);
  assert.equal(contractCodeOf("some other failure #3000"), undefined);
});

test("a refusal from a classic signer account with no contract named reads as too few signatures", () => {
  const e = explainError("HostError: Error(Auth, InvalidAction)\n\nError(Contract, #5)");
  assert.equal(e.name, "ClassicSignaturesTooLight");
  assert.match(e.message, /medium threshold/);
  // Raised by a named contract, the same number is not claimed to be this.
  const other = explainError(
    "Error(Contract, #5) raised by CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
  );
  assert.equal(other.name, "Unknown");
});

test("a classic delegate refusal logged in the smart account's own frame is still named as such", () => {
  const account = `C${"A".repeat(55)}`;
  const text = `Error(Contract, #5) raised by ${account}`;
  assert.equal(explainError(text).name, "Unknown");
  assert.equal(explainError(text, { accounts: [account] }).name, "ClassicSignaturesTooLight");
});
