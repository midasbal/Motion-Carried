import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assembleProposal,
  classicSigningText,
  confirmScreen,
  describeProposal,
  i128,
  type PasskeySigner,
  passkeyFingerprint,
  address as scAddress,
  TESTNET,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import { Address, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  type ApproveView,
  approvalResultNow,
  approveWithPasskey,
  approveWithPaste,
  approveWithWallet,
  confirmed,
  confirmFacts,
  confirmLines,
  loadApprove,
  passkeyNoteOf,
  signingExport,
} from "./approve.js";
import { goOnWithout, runIndependent, withCoverage } from "./independent.js";
import { checkerBytes, testChecker } from "./test-checker.js";
import { classicTreasury, fakePool, ID, testApp } from "./test-support.js";

const plan = (over: Partial<ApproveView["plan"]> = {}): ApproveView["plan"] => ({
  kind: "yes-no",
  token: "ab12cd34",
  reasons: [],
  warnings: [],
  firstPayees: [],
  typedTail: 8,
  ...over,
});

test("the buttons wait for what the plan asks: a yes, or the id, and the end of each first-time payee", () => {
  assert.equal(confirmed(plan(), { id: "", tails: [], yes: false }), false);
  assert.equal(confirmed(plan(), { id: "", tails: [], yes: true }), true);
  const typed = plan({ kind: "type-id" });
  assert.equal(confirmed(typed, { id: "ab12cd3", tails: [], yes: true }), false);
  assert.equal(confirmed(typed, { id: " ab12cd34 ", tails: [], yes: false }), true);
  const first = plan({
    firstPayees: ["GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB12345678"],
  });
  assert.equal(confirmed(first, { id: "", tails: [], yes: true }), false);
  assert.equal(confirmed(first, { id: "", tails: ["12345678"], yes: true }), true);
  assert.equal(confirmed(first, { id: "", tails: ["1234567x"], yes: true }), false);
});

test("the facts a signer confirms on name the payee in full, the amount, the fingerprint and what was not run", async () => {
  const { proposal, payee } = classicTreasury();
  const screen = await confirmScreen(undefined, () => fakePool({}) as never, TESTNET, proposal, {
    notRead: "this test reads nothing",
  });
  const independent = await runIndependent(testChecker(), proposal);
  const facts = confirmFacts(screen, independent);
  assert.ok(
    facts.some((f) => f.includes(payee) && f.includes("5")),
    "payee in full with the amount",
  );
  assert.ok(facts.some((f) => /^Fingerprint to compare on another device: [0-9a-f ]+$/.test(f)));
  assert.ok(
    facts.some((f) => /Independent check in this browser .*3 of 3 comparisons agree/.test(f)),
  );
  assert.ok(facts.some((f) => /does not guard against this site serving a changed page/.test(f)));
});

test("a check that disagreed stops every way of signing, with the sentence the command line gives", async () => {
  const { proposal, payee } = classicTreasury();
  const changed = checkerBytes();
  const at = Math.floor(changed.length / 2);
  changed[at] = (changed[at] ?? 0) ^ 1;
  const independent = await runIndependent(
    testChecker(async () => changed),
    proposal,
  );
  assert.match(
    independent.blocked ?? "",
    /^The independent check disagrees with this proposal \(1 mismatch\)\. Nothing was signed\./,
  );
  const app = testApp(fakePool({}));
  const view = {
    proposal,
    independent,
    passkeys: [],
    state: undefined,
    facts: [],
  } as unknown as ApproveView;
  await assert.rejects(approveWithPaste(app, view, "AAAA"), /Nothing was signed/);
  await assert.rejects(approveWithWallet(app, view, {} as never, payee), /Nothing was signed/);
  await assert.rejects(approveWithPasskey(app, view, {} as never), /Nothing was signed/);
  // The same view with a check that agreed gets past the gate, to the next refusal.
  const fine = await runIndependent(testChecker(), proposal);
  await assert.rejects(
    approveWithPaste(app, { ...view, independent: fine }, ""),
    /Paste the signed result first/,
  );
});

test("a check that did not run stops a signature until the box is ticked, and one that disagreed stops it whatever is ticked", async () => {
  const { proposal } = classicTreasury();
  const independent = await runIndependent(undefined, proposal);
  const view = { proposal, independent } as unknown as ApproveView;
  await assert.rejects(approveWithPaste(testApp(fakePool({})), view, ""), /could not run/);
  const ticked = { proposal, independent: goOnWithout(independent) } as unknown as ApproveView;
  await assert.rejects(
    approveWithPaste(testApp(fakePool({})), ticked, ""),
    /Paste the signed result first/,
  );
  const disagreed = {
    ...independent,
    overridable: false,
    blocked: "The independent check disagrees with this proposal (1 mismatch).",
  };
  const stuck = { proposal, independent: goOnWithout(disagreed) } as unknown as ApproveView;
  await assert.rejects(approveWithPaste(testApp(fakePool({})), stuck, ""), /disagrees/);
});

test("on the main network nothing is signed and the section says why, before the pool is asked", async () => {
  const pool = fakePool({});
  const app = testApp(pool, undefined, {
    VITE_NETWORK: "mainnet",
    VITE_POOL_URL: "https://pool.test",
  });
  const out = await loadApprove(app, ID);
  assert.equal(out.kind, "unavailable");
  assert.match(out.kind === "unavailable" ? out.why : "", /only reads from mainnet/);
  assert.deepEqual(pool.calls, []);
});

test("what a wallet is asked to sign is the network and each chunk's unsigned transaction", () => {
  const { proposal } = classicTreasury();
  const app = testApp(fakePool({}));
  const lines = signingExport(app, { proposal } as ApproveView);
  assert.equal(lines[0], `Network passphrase: ${TESTNET.passphrase}`);
  assert.deepEqual(
    lines.slice(1),
    classicSigningText(proposal).map((t) => t.txXdr),
  );
  assert.throws(
    () => signingExport(app, { proposal: { ...proposal, kind: "smart" } } as ApproveView),
    /address of the delegated signer/,
  );
});

test("a pasted result is verified: the right signature is taken in, any other text is refused and nothing is made of it", async () => {
  const { proposal, signers, horizon } = classicTreasury();
  const app = testApp(fakePool({}), { horizon });
  const view = {
    proposal,
    independent: await runIndependent(testChecker(), proposal),
  } as ApproveView;
  const [text] = classicSigningText(proposal);
  const tx = TransactionBuilder.fromXDR(text?.txXdr ?? "", TESTNET.passphrase);
  tx.sign(signers[1] as never);
  const taken = await approveWithPaste(app, view, `\n${tx.toXDR()}\n`);
  assert.equal(taken.sessions[0]?.signer, signers[1]?.publicKey());
  await assert.rejects(approveWithPaste(app, view, "   "), /Paste the signed result/);
  await assert.rejects(
    approveWithPaste(app, view, "AAAA"),
    /not a transaction|No complete approval/,
  );
  const unsigned = await approveWithPaste(app, view, text?.txXdr ?? "").catch((e: Error) => e);
  assert.match(String(unsigned), /No complete approval was found/);
});

const passkey = (n: number): PasskeySigner => {
  const keyData = new Uint8Array([4, ...new Uint8Array(64).fill(n), n, n, n, n]);
  return {
    verifier: TESTNET_CONTRACTS.webauthnVerifier,
    keyDataHex: Buffer.from(keyData).toString("hex"),
    publicKey65: keyData.slice(0, 65),
    credentialId: keyData.slice(65),
  } as PasskeySigner;
};

test("the approve page says which passkeys can still approve, that none is left when all have approved, and nothing when the rules have no passkey", () => {
  const app = testApp(fakePool({}));
  assert.equal(passkeyNoteOf(app, 0, []), "");
  assert.match(passkeyNoteOf(app, 3, []), /no passkey left to ask/);
  const left = passkeyNoteOf(app, 3, [passkey(2)]);
  assert.match(
    left,
    /^Passkeys that can still approve: passkey [0-9a-f]{8} \[check [0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5}\]\./,
  );
  assert.match(left, /None of them was registered in this browser/);
  const fingerprint = passkeyFingerprint(
    new Uint8Array([4, ...new Uint8Array(64).fill(2), 2, 2, 2, 2]),
  );
  assert.ok(left.includes(fingerprint));
  assert.ok(
    !left.includes(
      passkeyFingerprint(new Uint8Array([4, ...new Uint8Array(64).fill(1), 1, 1, 1, 1])),
    ),
  );
});

test("a payment of a token that is not a Stellar asset keeps its payee and amount on the confirmation", () => {
  const treasury = StrKey.encodeContract(Buffer.alloc(32, 1));
  const token = StrKey.encodeContract(Buffer.alloc(32, 66));
  const payee = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
  const call = {
    contract: token,
    function: "transfer",
    args: [scAddress(treasury), scAddress(payee), i128(123_4567000n)],
  };
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(treasury).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(token).toScAddress(),
          functionName: call.function,
          args: [...call.args],
        }),
      ),
      subInvocations: [],
    }),
  });
  const decode = describeProposal(
    assembleProposal({
      network: TESTNET,
      account: treasury,
      wasmHash: TESTNET_CONTRACTS.accountWasmHash,
      call,
      entry,
      ruleIds: [1],
    }),
  );
  assert.ok(
    decode.warnings.some((w) => w.code === "unknown-token-transfer"),
    "the token is not one the product knows",
  );
  const kept = confirmLines(decode);
  assert.ok(
    kept.some((l) => l.pays?.payee === payee),
    "the payee of the payment line is kept",
  );
  assert.ok(
    kept.some((l) => l.text.includes(payee) && /1234567000|123\.4567|base units/.test(l.text)),
    "its amount is on the same line",
  );
});

test("the sentence about the next chunk is replaced once every chunk has run, and kept while one is still to run", () => {
  const posted = {
    text: "Approved. The proposal is ready; 2 signers have approved. Chunk 1 can run now: the Execute section below runs it. Took in 2 approvals from signed transactions.",
    standing: "Chunk 1 can run now: the Execute section below runs it.",
  };
  assert.equal(approvalResultNow(posted, false), posted.text);
  const later = approvalResultNow(posted, true);
  assert.doesNotMatch(later, /can run now/);
  assert.match(
    later,
    /2 signers have approved\. Every chunk of this proposal has run\. Took in 2 approvals/,
  );
});

test("what the independent check recomputed is said once in the facts a signer confirms on, not twice", async () => {
  const { proposal } = classicTreasury();
  const screen = await confirmScreen(undefined, () => fakePool({}) as never, TESTNET, proposal, {
    notRead: "this test reads nothing",
  });
  const independent = withCoverage(await runIndependent(testChecker(), proposal), proposal);
  const facts = confirmFacts(screen, independent);
  assert.equal(facts.filter((f) => /recomputed/i.test(f)).length, proposal.chunks.length);
  assert.equal(facts.filter((f) => /^Independent check in this browser/.test(f)).length, 1);
  assert.ok(
    facts.some((f) =>
      /it recomputed and compared .*\. The checker does not read the sentences above and does not work out how an amount displays in a token's decimals\.$/.test(
        f,
      ),
    ),
  );
});
