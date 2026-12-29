import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { externalSigner } from "../accounts/signers.js";
import { fromHex } from "../bytes.js";
import { loadFixture } from "../fixtures.js";
import type { TreasuryState } from "../pool/membership.js";
import { messageChallenge, proofFromAssertion, signMessage } from "../pool/proof.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { attestationOf, withAttestation } from "./attestation.js";
import {
  type AuditDeps,
  type AuditPack,
  annotateStatement,
  buildAuditPack,
  digestOf,
  parseAuditPack,
  verifyAuditPack,
} from "./audit.js";
import { CSV_COLUMNS, csvField, inertCell, statementCsv } from "./csv.js";
import { readClassicBalances, scanClassicAccount } from "./read.js";
import { type ChainRecording, replayHorizon } from "./replay.js";
import { buildStatement, type Statement } from "./statement.js";

const PASS = Networks.TESTNET;
const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
const idOf = (label: string): string =>
  Object.entries(rec.accounts).find(([, v]) => v.label === label)?.[0] ?? "";

async function statementOf(label: string): Promise<Statement> {
  const h = replayHorizon(rec);
  const id = idOf(label);
  const bal = await readClassicBalances(h, id);
  const scan = await scanClassicAccount(h, id);
  return buildStatement({
    network: "testnet",
    treasury: id,
    kind: "classic",
    movements: scan.movements,
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: scan.throughLedger, gaps: scan.gaps },
    chain: bal.balances,
    builtAt: 1_800_000_000,
  });
}

test("every cell that could run as a formula is made inert, and nothing else is changed", () => {
  for (const bad of ["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx", "=cmd|' /C calc'!A0"]) {
    assert.equal(inertCell(bad), `'${bad}`, JSON.stringify(bad));
  }
  for (const fine of ["", "G123", "1.5", "a=b", "x+y", "made outside Motion Carried"]) {
    assert.equal(inertCell(fine), fine);
  }
  assert.equal(csvField('say "hi", ok'), '"say ""hi"", ok"');
  assert.equal(csvField("=A1,B1"), `"'=A1,B1"`);
  assert.equal(csvField(undefined), "");
});

test("the statement CSV has stable columns, one row per movement, and an injected note stays inert", async () => {
  const st = await statementOf("A");
  const annotated = annotateStatement(st, [], new Map());
  const csv = statementCsv(annotated);
  const lines = csv.trimEnd().split("\n");
  assert.equal(lines[0], CSV_COLUMNS.join(","));
  const moves = st.assets.reduce((n, a) => n + a.lines.length, 0);
  assert.equal(lines.length, moves + 1);
  assert.ok(lines.some((l) => l.endsWith("no proposal found in the pool")));
  // An approver note an attacker could influence must not become a formula.
  const evil: Statement = {
    ...annotated,
    assets: annotated.assets.map((a, i) =>
      i === 0 && a.lines[0]
        ? {
            ...a,
            lines: [
              { ...a.lines[0], approversNote: '=HYPERLINK("http://x")' },
              ...a.lines.slice(1),
            ],
          }
        : a,
    ),
  };
  assert.match(statementCsv(evil), /"'=HYPERLINK\(""http:\/\/x""\)"/);
  for (const row of statementCsv(evil).split("\n").slice(1)) {
    for (const cell of row.split(",")) assert.ok(!/^[=+@]/.test(cell), cell);
  }
});

test("an audit pack round trips, is re-checked against the chain, and fails when it or the chain disagrees", async () => {
  const st = await statementOf("B");
  const pack = buildAuditPack({
    statement: annotateStatement(st, [], new Map()),
    provenance: [],
    proposals: [],
    createdAt: 1_800_000_000,
  });
  const text = JSON.stringify(pack);
  const back = parseAuditPack(text);
  const deps = {
    horizon: replayHorizon(rec),
    passphrase: PASS,
    verifiers: { ed25519: [], webauthn: [] },
  };
  const ok = await verifyAuditPack(back, deps);
  const by = (v: typeof ok, id: string) => v.checks.find((c) => c.id === id)?.status;
  assert.equal(ok.ok, true, JSON.stringify(ok.checks));
  assert.equal(by(ok, "pack-unchanged"), "holds");
  assert.equal(by(ok, "arithmetic"), "holds");
  assert.equal(by(ok, "movements"), "holds");
  assert.equal(by(ok, "balance-now"), "holds");
  assert.equal(
    by(ok, "approvers"),
    "cannot-check",
    "a pack with no approvers says so instead of passing",
  );

  // Edit a line: the digest, the arithmetic and the movements all notice.
  const edited = JSON.parse(text) as typeof pack;
  const line = edited.statement.assets[0]?.lines[0];
  assert.ok(line);
  (line.movement as { delta: string }).delta = "1";
  const bad = await verifyAuditPack(edited, deps);
  assert.equal(bad.ok, false);
  assert.equal(by(bad, "pack-unchanged"), "failed");
  assert.equal(by(bad, "movements"), "failed");

  // The chain moves on: a payment after the pack still follows from the pack's closing balance.
  const later = JSON.parse(JSON.stringify(rec)) as typeof rec;
  const acct = later.accounts[idOf("B")];
  assert.ok(acct);
  assert.deepEqual(
    (await verifyAuditPack(back, { ...deps, horizon: replayHorizon(later) })).ok,
    true,
  );
  // A balance that no movement explains is a failure, not a pass.
  const nat = acct.balances.find((b) => b.asset_type === "native");
  assert.ok(nat);
  (nat as { balance: string }).balance = "1.0000000";
  const drift = await verifyAuditPack(back, { ...deps, horizon: replayHorizon(later) });
  assert.equal(by(drift, "balance-now"), "failed");
});

test("a file that is not a pack is refused plainly", () => {
  assert.throws(() => parseAuditPack("nope"), /not JSON/);
  assert.throws(() => parseAuditPack("{}"), /not an audit pack/);
});

test("a pack whose figures were edited and whose digest was made again is still caught, from its own numbers", async () => {
  const st = await statementOf("B");
  const pack = buildAuditPack({
    statement: annotateStatement(st, [], new Map()),
    provenance: [],
    proposals: [],
    createdAt: 1_800_000_000,
  });
  const forged = JSON.parse(JSON.stringify(pack)) as typeof pack & {
    statement: { assets: { totals: { received: string }; dust: { total: string } }[] };
  };
  // The forger changes a total and fixes the digest so the file looks untouched.
  const a = forged.statement.assets[0];
  assert.ok(a);
  a.totals.received = String(BigInt(a.totals.received) + 1n);
  const { digest: _old, ...body } = forged;
  const remade = { ...body, digest: digestOf(body as never) };
  const deps = {
    horizon: replayHorizon(rec),
    passphrase: PASS,
    verifiers: { ed25519: [], webauthn: [] },
  };
  const out = await verifyAuditPack(remade as never, deps);
  const by = (id: string) => out.checks.find((c) => c.id === id)?.status;
  assert.equal(by("pack-unchanged"), "holds", "the digest alone cannot tell");
  assert.equal(by("rederived"), "failed");
  assert.equal(out.ok, false);
  assert.match(
    out.checks.find((c) => c.id === "pack-unchanged")?.text ?? "",
    /internally consistent.*not a signature/,
  );
});

test("a pack that could not be compared with the chain is neither a pass nor a failure", async () => {
  const st = await statementOf("B");
  const pack = buildAuditPack({
    statement: annotateStatement(st, [], new Map()),
    provenance: [],
    proposals: [],
    createdAt: 1_800_000_000,
  });
  const down = {
    async get() {
      throw new Error("network down");
    },
  };
  const out = await verifyAuditPack(pack, {
    horizon: down as never,
    passphrase: PASS,
    verifiers: { ed25519: [], webauthn: [] },
  });
  assert.equal(out.ok, true);
  assert.equal(out.checkedAgainstChain, false, "nothing was checked against the chain");
});

test("a file with the right name but the wrong shape is refused before anything reads it", () => {
  const good = JSON.stringify({
    format: "motion-carried-audit",
    version: 1,
    digest: "x",
    statement: { assets: "nope" },
  });
  assert.throws(() => parseAuditPack(good), /not a usable audit pack/);
});

/** A software passkey: a P-256 key that answers a challenge the way a device does. */
function softPasskey(origin = "https://motion-carried.vercel.app") {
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
    const message = Buffer.concat([
      authenticatorData,
      createHash("sha256").update(clientDataJson).digest(),
    ]);
    return {
      signature: new Uint8Array(
        sign("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" }),
      ),
      authenticatorData: new Uint8Array(authenticatorData),
      clientDataJson: new Uint8Array(clientDataJson),
    };
  };
  return { publicKey65, credentialId, answer };
}

test("a signer's attestation says who vouched for this content, and no more", async () => {
  const st = await statementOf("B");
  const pack = buildAuditPack({
    statement: annotateStatement(st, [], new Map()),
    provenance: [],
    proposals: [],
    createdAt: 1_800_000_000,
  });
  const key = Keypair.random();
  const outsider = Keypair.random();
  const state = {
    account: { signers: [{ key: key.publicKey(), weight: 1, type: "ed25519_public_key" }] },
    now: 1_800_000_000,
  } as unknown as TreasuryState;
  const deps = {
    horizon: replayHorizon(rec),
    passphrase: PASS,
    verifiers: { ed25519: [], webauthn: [] },
    treasuryState: async () => state,
  };
  const at = 1_800_000_100;
  const attest = (to: AuditPack, by: Keypair): AuditPack =>
    withAttestation(to, { at, proof: signMessage(attestationOf(to, at), by) });
  const statuses = async (p: AuditPack, d: AuditDeps = deps) => {
    const v = await verifyAuditPack(parseAuditPack(JSON.stringify(p)), d);
    return {
      ok: v.ok,
      pack: v.checks.find((c) => c.id === "pack-unchanged")?.status,
      attestations: v.checks.filter((c) => c.id === "attestation"),
    };
  };

  const none = await statuses(pack);
  assert.deepEqual([none.ok, none.attestations.length], [true, 0]);

  const signed = attest(pack, key);
  assert.equal(signed.digest, pack.digest, "an attestation does not change the digest");
  const good = await statuses(signed);
  assert.equal(good.ok, true);
  assert.equal(good.pack, "holds");
  assert.equal(good.attestations[0]?.status, "holds");
  assert.match(good.attestations[0]?.text ?? "", new RegExp(`${key.publicKey()}.*does not show`));

  // A second signer adds theirs; the same key again replaces its own.
  const both = attest(attest(signed, outsider), key);
  assert.equal(both.attestations?.length, 2);
  const judged = await statuses(both);
  assert.equal(judged.ok, true, "a signature by a non-signer is not a failure");
  assert.deepEqual(
    judged.attestations.map((c) => c.status),
    ["cannot-check", "holds"],
  );
  assert.match(judged.attestations[0]?.text ?? "", /is not a signer/);

  const blind = await statuses(signed, { ...deps, treasuryState: async () => undefined });
  assert.equal(blind.attestations[0]?.status, "cannot-check");

  // Changed content with a matching digest: the file looks consistent, the signature does not fit.
  const rewritten = buildAuditPack({ ...pack, createdAt: pack.createdAt + 1 });
  const moved = await statuses({ ...rewritten, attestations: signed.attestations ?? [] });
  assert.equal(moved.pack, "holds");
  assert.equal(moved.attestations[0]?.status, "failed");
  assert.equal(moved.ok, false);

  // The time is part of what was signed.
  const first = signed.attestations?.[0];
  assert.ok(first);
  const redated = await statuses({ ...pack, attestations: [{ ...first, at: at + 1 }] });
  assert.equal(redated.attestations[0]?.status, "failed");

  assert.throws(
    () => parseAuditPack(JSON.stringify({ ...pack, attestations: [{ at, proof: {} }] })),
    /attestation in it is malformed/,
  );
});

test("a passkey signer's attestation counts only from a site the product accepts", async () => {
  const st = await statementOf("B");
  const pack = buildAuditPack({
    statement: annotateStatement(st, [], new Map()),
    provenance: [],
    proposals: [],
    createdAt: 1_800_000_000,
  });
  const verifier = TESTNET_CONTRACTS.webauthnVerifier;
  const at = 1_800_000_100;
  for (const [site, status] of [
    ["https://motion-carried.vercel.app", "holds"],
    ["https://look-alike.example", "failed"],
  ] as const) {
    const passkey = softPasskey(site);
    const message = attestationOf(pack, at);
    const proof = await proofFromAssertion(
      message,
      passkey,
      verifier,
      passkey.answer(messageChallenge(message)),
    );
    const state = {
      ledger: 100,
      rules: [
        { id: 0, validUntil: null, signers: [externalSigner(verifier, fromHex(proof.keyData))] },
      ],
    } as unknown as TreasuryState;
    const v = await verifyAuditPack(withAttestation(pack, { at, proof }), {
      horizon: replayHorizon(rec),
      passphrase: PASS,
      verifiers: { ed25519: [], webauthn: [verifier] },
      treasuryState: async () => state,
    });
    assert.equal(v.checks.find((c) => c.id === "attestation")?.status, status, site);
  }
});

test("an outgoing movement under a standing order says so, and one with no proposal and no order still says no proposal was found", async () => {
  const st = await statementOf("A");
  const out = st.assets
    .flatMap((a) => a.lines)
    .find((l) => BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee");
  assert.ok(out, "the fixture has an outgoing payment");
  const hash = out.movement.txHash;
  const provenance = [
    { txHash: hash, kind: "smart" as const, approvers: [], ruleIds: [7], notes: [] },
  ];
  const sentences = new Map([
    [7, 'sent under the standing order "rent" (rule 7), which needs no approval'],
  ]);
  const under = annotateStatement(st, provenance, new Map(), true, "the pool", sentences);
  const line = under.assets
    .flatMap((a) => a.lines)
    .find(
      (l) =>
        l.movement.txHash === hash && BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee",
    );
  assert.equal(line?.approversNote, sentences.get(7));
  const other = annotateStatement(
    st,
    [{ ...provenance[0], ruleIds: [3] } as (typeof provenance)[number]],
    new Map(),
    true,
    "the pool",
    sentences,
  );
  const noteOf = (s: typeof other): string | undefined =>
    s.assets
      .flatMap((a) => a.lines)
      .find(
        (l) =>
          l.movement.txHash === hash && BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee",
      )?.approversNote;
  // A rule with no signers that the treasury no longer holds: a finished or cancelled order, named as such.
  assert.match(
    noteOf(other) ?? "",
    /^sent under rule 3, which the treasury no longer holds; it had no signers/,
  );
  // A payment with approvers and no proposal, or with no rule at all, still says the pool had none.
  const unknown = annotateStatement(
    st,
    [{ txHash: hash, kind: "smart" as const, approvers: [], notes: [] }],
    new Map(),
    true,
    "the pool",
    sentences,
  );
  assert.equal(noteOf(unknown), "no proposal found in the pool");
  const signed = annotateStatement(
    st,
    [
      {
        txHash: hash,
        kind: "smart" as const,
        approvers: [{ signer: "G", kind: "g-key" }],
        ruleIds: [3],
        notes: [],
      } as never,
    ],
    new Map(),
    true,
    "the pool",
    sentences,
  );
  assert.equal(noteOf(signed), "no proposal found in the pool");
});
