import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { recoveryCommands } from "./recovery.js";
import type { AuthorityMap, DraftOp, MapSigner, RecoveryDraft } from "./types.js";

const ACCOUNT = "C".padEnd(56, "A");
const key = Keypair.random().publicKey();
const wallet = Keypair.random().publicKey();
const signers: MapSigner[] = [
  { id: "ed25519:key", label: "ana", kind: "key", address: key, canApprove: true },
  {
    id: "delegated:wallet",
    label: "wallet",
    kind: "delegated-account",
    address: wallet,
    canApprove: true,
  },
  { id: "passkey:abcd1234", label: "passkey abcd1234", kind: "passkey", canApprove: true },
] as never;
const map = { kind: "smart", signers } as unknown as AuthorityMap;
const draft = (ops: DraftOp[]): RecoveryDraft => ({
  status: "ready",
  steps: [],
  findings: [],
  critical: false,
  refused: [],
  notes: [],
  smart: { via: 1, ops },
});
const removal = (signer: string, ruleId = 1): DraftOp =>
  ({ kind: "remove-signer", signer, ruleId }) as unknown as DraftOp;

test("a key and a wallet are named in the command that removes them, and nothing else is printed for them", () => {
  const out = recoveryCommands(
    "testnet",
    ACCOUNT,
    draft([removal("ed25519:key"), removal("delegated:wallet")]),
    map,
    () => [1],
  );
  assert.deepEqual(out.commands, [
    `carried govern remove-signer ${ACCOUNT} --signer ed25519:${key} --signer delegated:${wallet} --via 1 --key NAME`,
  ]);
  assert.equal(out.note, undefined);
});

test("a passkey cannot be named on a command line: no line is printed for the change, and the note names the passkey", () => {
  const out = recoveryCommands(
    "testnet",
    ACCOUNT,
    draft([removal("ed25519:key"), removal("passkey:abcd1234")]),
    map,
    () => [1],
  );
  assert.deepEqual(out.commands, [], "a change that names a passkey gets no partial command");
  assert.match(
    out.note ?? "",
    /^passkey abcd1234 cannot be named on a command line \(only an Ed25519 key or a delegated account can\)/,
  );
});

test("a draft that is not ready, and a main network, print no command", () => {
  assert.deepEqual(recoveryCommands("testnet", ACCOUNT, undefined, map, () => []).commands, []);
  const main = recoveryCommands("mainnet", ACCOUNT, draft([removal("ed25519:key")]), map, () => [
    1,
  ]);
  assert.deepEqual(main.commands, []);
  assert.match(main.note ?? "", /test network only/);
});
