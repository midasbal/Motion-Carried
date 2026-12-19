import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newProposal, type Proposal } from "@motion-carried/core";
import { proposalFromFixture } from "@motion-carried/core/fixtures";
import { type Horizon, Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import { approve } from "./commands/approve.js";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";
import { saveKey } from "./keystore.js";

const NOW = 1_800_000_000;
const PASS = "a long enough passphrase";
const dir = mkdtempSync(join(tmpdir(), "carried-member-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const quiet: Io = {
  out: () => undefined,
  err: () => undefined,
  terminal: undefined,
  stdinLine: async () => {
    throw new Error("no passphrase may be asked before the refusal");
  },
};

const member = Keypair.random().publicKey();
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const stranger = Keypair.random();

function smartProposal(): Proposal {
  const { proposal: chunk } = proposalFromFixture("varial-test-b.json");
  return newProposal({
    kind: "smart",
    network: "testnet",
    creator: Keypair.random().publicKey(),
    createdAt: NOW,
    chunks: [chunk],
  });
}

/** A classic 2-of-3 (medium 2): the member account as the chain reports it. */
const horizon = (): Horizon.Server => {
  const page = { call: async () => ({ records: [] }) };
  const builder = {
    forAccount: () => ({ limit: () => page }),
    claimant: () => ({ limit: () => page }),
  };
  return {
    loadAccount: async () => ({
      accountId: () => member,
      signers: keys.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 3 },
      balances: [],
    }),
    offers: () => builder,
    claimableBalances: () => builder,
    transactions: () => builder,
  } as unknown as Horizon.Server;
};

async function setup(): Promise<void> {
  for (const [i, k] of [...keys, stranger].entries()) {
    await saveKey(dir, i < 3 ? `m${i + 1}` : "outsider", k, PASS, NOW, { cost: 2 ** 14 });
  }
}

const ctxFor = (p: Proposal) =>
  makeContext(
    { pool: "http://pool.test" },
    quiet,
    {},
    {
      now: () => NOW,
      client: () => ({ fetch: async () => ({ proposal: p, proof: {}, version: 1 }) }) as never,
      horizon,
      // The treasury cannot be read here: the member check against its rules is left to the pool.
      rpc: () => {
        throw new Error("offline");
      },
    },
  );

const run = (p: Proposal, options: Record<string, unknown>) =>
  approve.run(
    { positionals: [p.id], options: { "keys-dir": dir, ...options } } as never,
    ctxFor(p),
  );

test("approve as a member: one key of a 2-of-3 account is refused from the chain, before any passphrase and before signing", async () => {
  await setup();
  const p = smartProposal();
  await assert.rejects(
    run(p, { "as-member": member, "member-key": ["m1"] }),
    (e: unknown) =>
      e instanceof UsageError &&
      /carry a weight of 1 on G[A-Z0-9]+, below the medium threshold of 2/.test(e.message) &&
      /Nothing was signed/.test(e.message),
  );
});

test("approve as a member: keys that are not signers of the account are named in the refusal", async () => {
  const p = smartProposal();
  await assert.rejects(
    run(p, { "as-member": member, "member-key": ["m1", "outsider"] }),
    (e: unknown) =>
      e instanceof UsageError &&
      /weight of 1 /.test(e.message) &&
      /Not signers of .*: outsider/.test(e.message),
  );
});

test("approve as a member: the option combinations that cannot work are refused plainly", async () => {
  const p = smartProposal();
  await assert.rejects(
    run(p, { "member-key": ["m1"] }),
    (e: unknown) => e instanceof UsageError && /give --as-member G/.test(e.message),
  );
  await assert.rejects(
    run(p, { "as-member": member, key: "m1", "member-key": ["m1"] }),
    (e: unknown) => e instanceof UsageError && /do not combine/.test(e.message),
  );
  await assert.rejects(
    run(p, { "as-member": member }),
    (e: unknown) => e instanceof UsageError && /--member-key NAME/.test(e.message),
  );
  await assert.rejects(
    run(p, { "as-member": "not-an-address", "member-key": ["m1"] }),
    (e: unknown) => e instanceof UsageError && /not a G address/.test(e.message),
  );
  await assert.rejects(
    run(p, { "as-member": member, "member-key": ["nokey"] }),
    (e: unknown) => e instanceof UsageError && /no key named "nokey"/.test(e.message),
  );
});
