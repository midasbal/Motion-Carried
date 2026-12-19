import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  addApprovalSession,
  approvalFromAssertion,
  DEFAULT_ALLOWED_ORIGINS,
  exportBundle,
  externalSigner,
  newProposal,
  openProposal,
  type SmartProposal,
  signerId,
  signProposer,
  TESTNET_CONTRACTS,
  verifySmartProposal,
  webAuthnKeyData,
} from "@motion-carried/core";
import { proposalFromFixture } from "@motion-carried/core/fixtures";
import { Keypair } from "@stellar/stellar-sdk";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";
import { run } from "./main.js";

const NOW = 1_800_000_000;

/** A passkey that answers for the origin it is given: the authenticator signs for that site's host. */
function passkey(origin: string) {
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
  const host = new URL(origin).hostname;
  const answer = (challenge: Uint8Array) => {
    const clientDataJson = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: Buffer.from(challenge).toString("base64url"),
        origin,
      }),
    );
    const authenticatorData = Buffer.concat([
      createHash("sha256").update(host).digest(),
      Buffer.from([0x1d]),
      Buffer.from([0, 0, 0, 3]),
    ]);
    const msg = Buffer.concat([
      authenticatorData,
      createHash("sha256").update(clientDataJson).digest(),
    ]);
    return {
      signature: new Uint8Array(
        sign("sha256", msg, { key: privateKey, dsaEncoding: "ieee-p1363" }),
      ),
      authenticatorData: new Uint8Array(authenticatorData),
      clientDataJson: new Uint8Array(clientDataJson),
    };
  };
  return { publicKey65, credentialId, answer };
}

/** A proposal file holding one passkey approval made on `origin`. */
async function bundleFrom(origin: string): Promise<string> {
  const { proposal: chunk } = proposalFromFixture("varial-test-b.json");
  const creator = Keypair.random();
  const key = passkey(origin);
  const verifier = TESTNET_CONTRACTS.webauthnVerifier;
  let p = newProposal({
    kind: "smart",
    network: "testnet",
    creator: creator.publicKey(),
    createdAt: NOW,
    chunks: [chunk],
    label: "passkey origin test",
  });
  p = openProposal(p, NOW);
  const ref = externalSigner(verifier, webAuthnKeyData(key.publicKey65, key.credentialId));
  const approval = await approvalFromAssertion(
    p.chunks[0]?.signable as SmartProposal,
    [{ publicKey65: key.publicKey65, credentialId: key.credentialId }],
    verifier,
    {
      credentialId: key.credentialId,
      ...key.answer(verifySmartProposal(p.chunks[0]?.signable as SmartProposal).digest),
    },
    { rpId: new URL(origin).hostname, origin },
  );
  p = await addApprovalSession(
    p,
    { signer: signerId(ref), approvals: [{ scheme: "smart", approval }] },
    { now: NOW },
  );
  return exportBundle(
    { proposal: p, proof: signProposer(p, creator), version: 1, serverTime: NOW },
    NOW,
  );
}

function fakeIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => "",
    },
  };
}

const ctxOf = (g = {}, env: NodeJS.ProcessEnv = {}) => makeContext(g, fakeIo().io, env);

test("the command line accepts the product's own sites by default, plus the ones named, never fewer", () => {
  assert.deepEqual(ctxOf().passkey.origins, [...DEFAULT_ALLOWED_ORIGINS]);
  const more = ctxOf(
    { passkeyOrigins: ["https://treasury.example/"] },
    { MOTION_CARRIED_PASSKEY_ORIGINS: "https://a.example, http://localhost:9000" },
  ).passkey.origins;
  for (const o of DEFAULT_ALLOWED_ORIGINS) assert.ok(more.includes(o));
  for (const o of ["https://treasury.example", "https://a.example", "http://localhost:9000"])
    assert.ok(more.includes(o), o);
  assert.throws(() => ctxOf({ passkeyOrigins: ["https://x.example/path"] }), /not an origin/);
  assert.throws(() => ctxOf({ passkeyOrigins: ["ftp://x.example"] }), /http or https/);
});

test("a passkey approval from a site that is not listed is refused when a proposal file is read, and accepted when the site is named", async () => {
  const dir = mkdtempSync(join(tmpdir(), "passkey-origin-"));
  try {
    const good = join(dir, "good.json");
    const evil = join(dir, "evil.json");
    writeFileSync(good, await bundleFrom("https://motion-carried.vercel.app"));
    writeFileSync(evil, await bundleFrom("https://evil.example"));

    const okRun = fakeIo();
    assert.equal(await run(["inspect", good, "--offline", "--json"], okRun.io, {}), 0);

    const refused = fakeIo();
    assert.equal(await run(["inspect", evil, "--offline", "--json"], refused.io, {}), 1);
    const text = refused.out.join("");
    assert.match(text, /"code":"tampered"/);
    assert.match(text, /not one of the sites/);
    assert.match(text, /evil\.example/);

    // verify reads the same way.
    const verify = fakeIo();
    assert.equal(await run(["verify", evil, "--offline", "--json"], verify.io, {}), 1);

    // A self-hosted web app is named on purpose, by flag or by environment.
    const flagged = fakeIo();
    assert.equal(
      await run(
        ["inspect", evil, "--offline", "--json", "--passkey-origin", "https://evil.example"],
        flagged.io,
        {},
      ),
      0,
    );
    const envd = fakeIo();
    assert.equal(
      await run(["inspect", evil, "--offline", "--json"], envd.io, {
        MOTION_CARRIED_PASSKEY_ORIGINS: "https://evil.example",
      }),
      0,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
