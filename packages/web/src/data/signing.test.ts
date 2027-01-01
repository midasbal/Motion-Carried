import assert from "node:assert/strict";
import { test } from "node:test";
import { signProposer } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { approveVerdict } from "./approve.js";
import type { AppEnv } from "./env.js";
import { lifecycleVerdict } from "./lifecycle.js";
import { assertStillOpen, ProposalMovedOn, passkeyHostSentence } from "./signing.js";
import { classicTreasury, fakePool, testApp } from "./test-support.js";

const holding = (keys: string[]): AppEnv => ({
  ...testApp(fakePool({})),
  signerNames: () => ({ byKeyData: new Map(keys.map((k) => [k, `name ${k}`])) }),
});

test("a browser that holds passkeys but none of the signers' says that, and a host name is blamed only when a signer's passkey is held or none is held at all", () => {
  const signers = [{ keyDataHex: "aa" }, { keyDataHex: "bb" }];
  const none = passkeyHostSentence(holding(["cc"]), "site.test", "timed out", signers);
  assert.match(
    none,
    /^No passkey answered \(timed out\)\. This browser holds 1 passkey made on site\.test/,
  );
  assert.match(none, /none of it is one this asks for \(a signer of this treasury\)/);
  assert.doesNotMatch(
    none,
    /host name/,
    "a passkey that is not a signer is not blamed on the host name",
  );

  const two = passkeyHostSentence(holding(["cc", "dd"]), "site.test", "x", signers);
  assert.match(two, /holds 2 passkeys/);
  assert.match(two, /none of them is one this asks for/);

  for (const held of [["aa"], []]) {
    const host = passkeyHostSentence(holding(held), "site.test", "timed out", signers);
    assert.match(host, /A passkey works only on the host name it was made for/);
    assert.match(host, /this page is on site\.test/);
    assert.doesNotMatch(host, /holds \d+ passkey/);
  }
  const creating = passkeyHostSentence(holding(["cc"]), "site.test", "timed out");
  assert.match(
    creating,
    /^You closed the passkey prompt, or it timed out \(timed out\)\. Nothing was signed\./,
  );
  assert.match(creating, /Press the button again, or finish the treasury later/);
  assert.doesNotMatch(
    creating,
    /host name/,
    "with no signers known (a treasury being made) a prompt with no answer was closed, and the host is not blamed",
  );
});

test("the host name paragraph is shorter than the one it replaces: one sentence of cause and the accepted sites", () => {
  const app = holding([]);
  const text = passkeyHostSentence(app, "site.test", "why", [{ keyDataHex: "aa" }]);
  const before = `No passkey answered (why). A passkey works only on the host name it was made for, and this page is served from site.test. If this treasury's passkeys were made on another host name, approve there. Sites the product accepts passkey approvals from: ${app.acceptedSites.join(", ")}.`;
  assert.ok(text.length < before.length - 40, `${text.length} against ${before.length}`);
});

test("the proposal is read again before a passkey is asked, and one that was cancelled meanwhile asks nothing and says so", async () => {
  const { proposal, signers, horizon } = classicTreasury();
  const reply = (status: string) => ({
    proposal: { ...proposal, status },
    proof: signProposer(proposal, signers[0] as Keypair),
    version: 1,
    serverTime: 1000,
  });
  const at = (status: string) =>
    testApp(fakePool({ [`/v1/proposals/${proposal.id}`]: reply(status) }), { horizon });

  await assertStillOpen(at("collecting"), proposal.id, (q) => approveVerdict(at("collecting"), q));

  for (const status of ["invalidated", "expired"]) {
    const app = at(status);
    await assert.rejects(
      assertStillOpen(app, proposal.id, (q) => approveVerdict(app, q)),
      (e: unknown) =>
        e instanceof ProposalMovedOn &&
        /takes no more approvals/.test(e.message) &&
        /Nothing was asked of the browser/.test(e.message),
      `${status} still asked for a passkey`,
    );
    await assert.rejects(
      assertStillOpen(app, proposal.id, (q) => lifecycleVerdict(app, q)),
      /nothing left to cancel or withdraw/,
    );
  }
});

test("every place that asks a passkey or a wallet to approve or to cancel reads the proposal again first", async () => {
  const { readFileSync } = await import("node:fs");
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const approve = readFileSync(`${here}approve.ts`, "utf8");
  const lifecycle = readFileSync(`${here}lifecycle.ts`, "utf8");
  const asks = (approve.match(/assertStillOpen\(app, p\.id/g) ?? []).length;
  assert.equal(asks, 2, "approve: the passkey and the wallet");
  assert.equal((lifecycle.match(/assertStillOpen\(app, p\.id/g) ?? []).length, 2);
});
