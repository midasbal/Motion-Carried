import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import {
  MAX_LIST_BYTES,
  newProposal,
  parsePayeeCsv,
  passkeyProofId,
  payeeListProblemsText,
  proposerMessage,
  sep53Hash,
  signProposer,
  TESTNET,
  TESTNET_CONTRACTS,
  toHex,
  webAuthnKeyData,
} from "@motion-carried/core";
import { Asset, Keypair } from "@stellar/stellar-sdk";
import type { IndependentResult } from "./independent.js";
import {
  creatorOf,
  defaultAssetOf,
  noRuleSentence,
  PAYEE_EXAMPLE_LINE,
  payoutTokensOf,
  proveProposer,
  type ReadyDraft,
  readList,
  ruleForAsset,
} from "./propose.js";
import type { PasskeyKit, WalletKit } from "./signers.js";
import { classicTreasury, fakePool, testApp } from "./test-support.js";
import { failureLines } from "./text.js";

const GOOD = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const independent = { text: "", scope: "" } as unknown as IndependentResult;

test("a pasted list is read by core's reader and every problem is reported at once with its line", () => {
  const ok = readList(`${GOOD},1.5\n${GOOD},2`, "classic", "");
  assert.equal(ok.lines.length, 2);
  assert.throws(
    () => readList(`${GOOD},1\nnot-an-address,2\n${GOOD},=1+1`, "classic", ""),
    (e: Error) =>
      /problems? in the payee list; nothing was checked against the chain/.test(e.message) &&
      /2/.test(e.message),
  );
  assert.throws(() => readList("   ", "smart", ""), /Give the payees/);
  assert.throws(() => readList("x".repeat(MAX_LIST_BYTES + 1), "smart", ""), /larger than/);
  assert.throws(() => defaultAssetOf("NOT AN ASSET"), Error);
});

test("a proposer is a G address, or a passkey by its verifier and key data", () => {
  assert.equal(creatorOf({ kind: "g-key", address: GOOD }), GOOD);
  const passkey = {
    verifier: TESTNET_CONTRACTS.webauthnVerifier,
    keyDataHex: "04".padEnd(130, "ab"),
  } as never;
  assert.equal(
    creatorOf({ kind: "passkey", passkey }),
    passkeyProofId({
      verifier: TESTNET_CONTRACTS.webauthnVerifier,
      keyData: "04".padEnd(130, "ab"),
    }),
  );
});

function gKeyDraft() {
  const t = classicTreasury();
  const kp = t.signers[0] as Keypair;
  const draft: ReadyDraft = {
    proposal: t.proposal,
    creator: kp.publicKey(),
    signer: { kind: "g-key", address: kp.publicKey() },
    preflight: "",
    notes: [],
    balanceLines: [],
    totals: "",
    ends: [],
    facts: [],
    plan: { kind: "yes-no", token: "x", reasons: [], warnings: [], firstPayees: [], typedTail: 8 },
    independent,
    message: proposerMessage(t.proposal),
  };
  return { t, kp, draft };
}

const app = () => testApp(fakePool({}));
const wallet = (address: string, kp: Keypair): WalletKit => ({
  connect: async () => address,
  signTransaction: async () => "",
  signAuthEntry: async () => "",
  signMessage: async (message) => kp.sign(sep53Hash(message)),
});

test("a pasted signature is the proposer's proof only when the proposer made it over this proposal's message", async () => {
  const { t, kp, draft } = gKeyDraft();
  const good = signProposer(t.proposal, kp) as Extract<
    ReturnType<typeof signProposer>,
    { signature: string }
  >;
  const proof = await proveProposer(app(), draft, { kind: "paste", signature: good.signature });
  assert.deepEqual(proof, good);
  const other = signProposer(t.proposal, Keypair.random()) as typeof good;
  await assert.rejects(
    proveProposer(app(), draft, { kind: "paste", signature: other.signature }),
    /not the proposer's/,
  );
  await assert.rejects(proveProposer(app(), draft, { kind: "paste", signature: "zz" }), /64 bytes/);
});

test("a wallet signs the message only when it is connected as the proposer chosen", async () => {
  const { kp, draft } = gKeyDraft();
  const proof = await proveProposer(app(), draft, {
    kind: "wallet",
    kit: wallet(kp.publicKey(), kp),
  });
  assert.equal(proof.kind, "ed25519");
  const stranger = Keypair.random();
  await assert.rejects(
    proveProposer(app(), draft, { kind: "wallet", kit: wallet(stranger.publicKey(), stranger) }),
    /connected to .* but the proposer chosen is/,
  );
});

/** A software passkey, used as a test tool only: a P-256 key that answers a challenge the way a device does. */
function softPasskey(origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const publicKey65 = new Uint8Array(
    Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x as string, "base64url"),
      Buffer.from(jwk.y as string, "base64url"),
    ]),
  );
  const credentialId = new Uint8Array(randomBytes(32));
  const answer = (challenge: Uint8Array) => {
    const clientDataJson = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: Buffer.from(challenge).toString("base64url"),
        origin,
      }),
    );
    const authenticatorData = Buffer.concat([
      createHash("sha256").update(new URL(origin).hostname).digest(),
      Buffer.from([0x1d, 0, 0, 0, 1]),
    ]);
    const msg = Buffer.concat([
      authenticatorData,
      createHash("sha256").update(clientDataJson).digest(),
    ]);
    return {
      credentialId,
      signature: new Uint8Array(
        sign("sha256", msg, { key: privateKey, dsaEncoding: "ieee-p1363" }),
      ),
      authenticatorData: new Uint8Array(authenticatorData),
      clientDataJson: new Uint8Array(clientDataJson),
    };
  };
  return { publicKey65, credentialId, answer };
}

test("a passkey proves the proposer over the proposal's own message, and an answer from another passkey is refused", async () => {
  const t = classicTreasury();
  const site = "https://motion-carried.vercel.app";
  const mine = softPasskey(site);
  const verifier = TESTNET_CONTRACTS.webauthnVerifier;
  const keyDataHex = toHex(webAuthnKeyData(mine.publicKey65, mine.credentialId));
  const creator = passkeyProofId({ verifier, keyData: keyDataHex });
  const proposal = newProposal({
    kind: "classic",
    network: "testnet",
    creator,
    createdAt: 1000,
    chunks: t.proposal.chunks.map((c) => c.signable),
  });
  const passkey = {
    credentialId: mine.credentialId,
    publicKey65: mine.publicKey65,
    verifier,
    keyDataHex,
  };
  const draft: ReadyDraft = {
    ...gKeyDraft().draft,
    proposal,
    creator,
    signer: { kind: "passkey", passkey: passkey as never },
    message: proposerMessage(proposal),
  };
  const kit = (who: ReturnType<typeof softPasskey>): PasskeyKit => ({
    rpId: "motion-carried.vercel.app",
    origin: site,
    forProposal: async () => {
      throw new Error("not used");
    },
    forMessage: async (message) => who.answer(sep53Hash(message)),
  });
  const proof = await proveProposer(app(), draft, { kind: "passkey", kit: kit(mine) });
  assert.equal(proof.kind, "webauthn");
  await assert.rejects(
    proveProposer(app(), draft, { kind: "passkey", kit: kit(softPasskey(site)) }),
    /not the proposer chosen/,
  );
  // A G key proposer cannot be proved by a passkey, nor a passkey proposer by a pasted signature.
  await assert.rejects(
    proveProposer(app(), draft, { kind: "paste", signature: "00".repeat(64) }),
    /is a passkey/,
  );
});

test("a list with a bad line shows the line, not only the count of problems", () => {
  const said = failureLines(
    new Error(payeeListProblemsText(['Line 3: "=SUM(A1)" is not an amount.', "Line 4: nope"])),
  );
  assert.match(said, /2 problems in the payee list/);
  assert.match(said, /Line 3: "=SUM\(A1\)" is not an amount\./);
  assert.match(said, /Line 4: nope/);
  assert.equal(failureLines(new Error("a\u202eb")), "a\\u{202e}b");
});

test("the tokens a treasury can be paid in are those of its payout rules, each with the rule that approves it", () => {
  const T = "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K";
  const rules = [
    { id: 0, name: "governance", scope: { kind: "call", contract: "CTREASURY" } },
    { id: 1, name: "payout XLM", scope: { kind: "call", contract: TESTNET_CONTRACTS.nativeAsset } },
    { id: 2, name: "payout USD", scope: { kind: "call", contract: T } },
    { id: 3, name: "batch", scope: { kind: "call", contract: "CBATCH" } },
    { id: 4, name: "payout any", scope: { kind: "default" } },
  ];
  assert.deepEqual(payoutTokensOf(rules, "CTREASURY"), [
    { contract: TESTNET_CONTRACTS.nativeAsset, label: "XLM", rule: 1 },
    { contract: T, label: "USD", rule: 2 },
  ]);
});

test("the rule offered for a payout is the one of the token typed, and a rule name cannot carry control characters", () => {
  const T = "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K";
  const rules = [
    { id: 0, name: "governance", scope: { kind: "call", contract: "CTREASURY" } },
    { id: 1, name: "payout XLM", scope: { kind: "call", contract: TESTNET_CONTRACTS.nativeAsset } },
    { id: 2, name: "payout \u202eUSD", scope: { kind: "call", contract: T } },
  ];
  const tokens = payoutTokensOf(rules, "CTREASURY");
  const target = {
    classic: false,
    rules: rules.map((r) => ({ id: r.id, name: r.name })),
    tokens,
    passphrase: TESTNET.passphrase,
  };
  assert.equal(ruleForAsset(target, ""), "1");
  assert.equal(ruleForAsset(target, "xlm"), "1");
  assert.equal(ruleForAsset(target, T), "2");
  assert.equal(ruleForAsset(target, `  ${T} `), "2");
  // A token the treasury has no rule for, or text that is no asset, has no rule: none is put in its place.
  assert.equal(ruleForAsset(target, "USDC:GABC"), "");
  assert.equal(ruleForAsset(target, "not an asset"), "");
  assert.equal(
    ruleForAsset({ ...target, classic: true }, "not an asset"),
    "0",
    "a classic treasury has no rules",
  );
  // CODE:ISSUER is the contract of that issued asset, read as the create page reads it.
  const issuer = Keypair.random().publicKey();
  const issued = new Asset("USDC", issuer).contractId(TESTNET.passphrase);
  const withIssued = {
    ...target,
    rules: [...target.rules, { id: 3, name: "payout USDC" }],
    tokens: [...tokens, { contract: issued, label: "USDC", rule: 3 }],
  };
  assert.equal(ruleForAsset(withIssued, `USDC:${issuer}`), "3");
  assert.equal(ruleForAsset(withIssued, `  USDC:${issuer} `), "3");
  assert.equal(ruleForAsset(withIssued, `EURC:${issuer}`), "", "another code is another asset");
  assert.equal(
    tokens[1]?.label.includes("\u202e"),
    false,
    "the label is written without the bidi control",
  );
});

test("the example line under the payee list is itself a valid payee line", () => {
  const parsed = parsePayeeCsv(PAYEE_EXAMPLE_LINE, { kind: "smart" });
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.lines.length, 1);
  assert.equal(parsed.lines[0]?.amount, "12.5");
  const classic = parsePayeeCsv(`${PAYEE_EXAMPLE_LINE},invoice 42`, { kind: "classic" });
  assert.deepEqual(classic.errors, []);
});

test("an asset with no payout rule is answered with a sentence that says so and names what the treasury can pay, never with another rule, the Default rule included", () => {
  const target = {
    classic: false,
    rules: [
      { id: 0, name: "default" },
      { id: 1, name: "payout XLM" },
    ],
    tokens: [{ contract: TESTNET_CONTRACTS.nativeAsset, label: "XLM", rule: 1 }],
    passphrase: TESTNET.passphrase,
  };
  assert.equal(noRuleSentence(target, ""), undefined);
  const text = noRuleSentence(target, "USDC:GABC");
  assert.match(text ?? "", /no payout rule for USDC:GABC/);
  assert.match(text ?? "", /It can pay XLM\./);
  assert.match(text ?? "", /cannot be added to an existing treasury/);
  assert.equal(ruleForAsset(target, "USDC:GABC"), "", "the Default rule 0 is not offered");
  const none = noRuleSentence({ ...target, tokens: [] }, "");
  assert.match(none ?? "", /no payout rule for XLM/);
  assert.match(none ?? "", /no payout rule for any token/);
  assert.equal(noRuleSentence({ ...target, classic: true }, "USDC:GABC"), undefined);
});
