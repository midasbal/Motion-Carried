import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  addClassicSigner,
  createClassicPayout,
  createClassicProposal,
  exportBundle,
  MAINNET,
  type Proposal,
  parseSignatureFile,
  signProposer,
  TESTNET,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { COMMANDS } from "./commands/registry.js";
import { overview } from "./help.js";
import type { Io } from "./io.js";
import { run } from "./main.js";

const NOW = 1_800_000_000;
const treasury = Keypair.random().publicKey();
const creator = Keypair.random();

function fakeIo(stdin: string[] = []): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const lines = [...stdin];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => {
        const l = lines.shift();
        if (l === undefined) throw new Error("Standard input has no more lines");
        return l;
      },
    },
  };
}

function bundleOf(p: Proposal): string {
  return exportBundle(
    { proposal: p, proof: signProposer(p, creator), version: 1, serverTime: NOW },
    NOW,
  );
}

const payout = (network = TESTNET): Proposal =>
  createClassicPayout({
    account: treasury,
    creator: creator.publicKey(),
    accountSequence: "100",
    lines: [{ to: Keypair.random().publicKey(), amount: "12.5" }],
    networkPassphrase: network.passphrase,
    network: network.name,
    now: NOW,
  });

const governance = (): Proposal =>
  createClassicProposal({
    account: treasury,
    creator: creator.publicKey(),
    accountSequence: "100",
    groups: [[addClassicSigner(Keypair.random().publicKey(), 1)]],
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: NOW,
  });

function workspace<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "carried-cli-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** Any attempt to use the network fails the test: the offline commands must not try. */
function noNetwork(t: { mock: { method: (o: object, n: string, f: () => never) => void } }): void {
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("the network was used");
  });
}

test("the overview lists every registered command", () => {
  const lines = overview("test").split("\n");
  const missing = COMMANDS.map((c) => c.name).filter(
    (name) => !lines.some((l) => l.startsWith(`  ${name} `)),
  );
  assert.deepEqual(missing, []);
});

test("help lists every command; an unknown command is a usage error", async () => {
  const a = fakeIo();
  assert.equal(await run(["help"], a.io), 0);
  const text = a.out.join("");
  for (const c of [
    "verify",
    "propose",
    "approve",
    "execute",
    "export",
    "import",
    "cancel",
    "withdraw",
    "revoke",
    "sign",
    "watch",
    "webhook add",
    "webhook list",
    "webhook remove",
    "key new",
  ]) {
    assert.ok(text.includes(c), c);
  }
  const b = fakeIo();
  assert.equal(await run(["help", "sign"], b.io), 0);
  assert.match(b.out.join(""), /opens no network connection/);
  const c = fakeIo();
  assert.equal(await run(["wat"], c.io), 2);
  assert.equal(await run(["webhook", "add", "--secret", "x"], fakeIo().io), 2);
});

test("offline: a proposal file is verified and signed with no network, and the signatures verify", async (t) => {
  noNetwork(t);
  await workspace(async (dir) => {
    const p = payout();
    const file = join(dir, "payout.json");
    writeFileSync(file, bundleOf(p));
    const signer = Keypair.random();

    const v = fakeIo();
    assert.equal(
      await run(["verify", file, "--offline", "--digest-bin", "/none", "--json"], v.io),
      0,
    );
    const report = JSON.parse(v.out.join(""));
    assert.equal(report.id, p.id);
    assert.equal(report.ok, true);
    assert.equal(report.independent.available, false);
    assert.match(report.recomputed, /1 transaction hash/);

    const out = join(dir, "alice.sig.json");
    const s = fakeIo([signer.secret()]);
    assert.equal(
      await run(
        ["sign", file, "--key-stdin", "--yes", "--out", out, "--digest-bin", "/none"],
        s.io,
      ),
      0,
      s.err.join(""),
    );
    const session = await parseSignatureFile(readFileSync(out, "utf8"), p);
    assert.equal(session.signer, signer.publicKey());
    assert.equal(session.approvals.length, 1);
    assert.ok(
      !readFileSync(out, "utf8").includes(signer.secret()),
      "the file holds a signature, not the key",
    );
    assert.ok(
      !s.out.join("").includes(signer.secret()) && !s.err.join("").includes(signer.secret()),
    );

    // A signature file belongs to one proposal.
    const other = payout();
    await assert.rejects(
      () => parseSignatureFile(readFileSync(out, "utf8"), { ...other, id: "0".repeat(64) }),
      /different proposal/,
    );
  });
});

test("signing asks first: no terminal and no flag signs nothing; a governance file refuses --yes but accepts the id it was told to expect", async (t) => {
  noNetwork(t);
  await workspace(async (dir) => {
    const routine = join(dir, "routine.json");
    writeFileSync(routine, bundleOf(payout()));
    const none = fakeIo([Keypair.random().secret()]);
    assert.equal(
      await run(
        ["sign", routine, "--key-stdin", "--out", join(dir, "x.json"), "--digest-bin", "/none"],
        none.io,
      ),
      2,
    );
    assert.match(none.err.join(""), /no terminal/i);

    const g = governance();
    const gfile = join(dir, "gov.json");
    writeFileSync(gfile, bundleOf(g));
    const refused = fakeIo([Keypair.random().secret()]);
    assert.equal(
      await run(
        [
          "sign",
          gfile,
          "--key-stdin",
          "--yes",
          "--out",
          join(dir, "g.json"),
          "--digest-bin",
          "/none",
        ],
        refused.io,
      ),
      2,
    );
    assert.match(refused.err.join(""), /--yes is not accepted/);
    const wrong = fakeIo([Keypair.random().secret()]);
    assert.equal(
      await run(
        [
          "sign",
          gfile,
          "--key-stdin",
          "--expect",
          "000000000000",
          "--out",
          join(dir, "g.json"),
          "--digest-bin",
          "/none",
        ],
        wrong.io,
      ),
      2,
    );
    const right = fakeIo([Keypair.random().secret()]);
    const out = join(dir, "g.json");
    assert.equal(
      await run(
        [
          "sign",
          gfile,
          "--key-stdin",
          "--expect",
          g.id.slice(0, 12),
          "--out",
          out,
          "--digest-bin",
          "/none",
        ],
        right.io,
      ),
      0,
      right.err.join(""),
    );
    assert.ok(readFileSync(out, "utf8").includes(g.id));
  });
});

test("a tampered file is refused before anything is shown or signed", async (t) => {
  noNetwork(t);
  await workspace(async (dir) => {
    const bundle = JSON.parse(bundleOf(payout()));
    bundle.proposal.chunks[0].signable.txHash = "ab".repeat(32);
    const file = join(dir, "bad.json");
    writeFileSync(file, JSON.stringify(bundle));
    const v = fakeIo();
    assert.equal(await run(["verify", file, "--offline"], v.io), 1);
    assert.match(v.err.join(""), /does not verify|not verify|different|hash/i);
    const s = fakeIo([Keypair.random().secret()]);
    assert.equal(
      await run(["sign", file, "--key-stdin", "--yes", "--out", join(dir, "n.json")], s.io),
      1,
    );
  });
});

test("signing is refused on mainnet, by the network flag and by the file's own network", async (t) => {
  noNetwork(t);
  await workspace(async (dir) => {
    const file = join(dir, "main.json");
    writeFileSync(file, bundleOf(payout(MAINNET)));
    const a = fakeIo([Keypair.random().secret()]);
    assert.equal(
      await run(["sign", file, "--key-stdin", "--yes", "--out", join(dir, "m.json")], a.io),
      1,
    );
    assert.match(a.err.join(""), /Signing and submitting are disabled/);
    const b = fakeIo([Keypair.random().secret()]);
    assert.equal(
      await run(
        [
          "sign",
          file,
          "--network",
          "mainnet",
          "--key-stdin",
          "--yes",
          "--out",
          join(dir, "m.json"),
        ],
        b.io,
      ),
      1,
    );
    assert.match(b.err.join(""), /Signing and submitting are disabled/);
  });
});
