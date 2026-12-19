import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createClassicPayout,
  lookalike,
  type PoolClient,
  type Proposal,
  TESTNET,
} from "@motion-carried/core";
import type { Horizon } from "@stellar/stellar-sdk";
import { Keypair } from "@stellar/stellar-sdk";
import { propose } from "./commands/propose.js";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";
import { loadBook, saveBook, withPayee } from "./payees.js";
import { checkProposalPayees, dustSendersOf, readPayees } from "./payout.js";

const NOW = 1_800_000_000;
const quiet = (): { io: Io; err: string[] } => {
  const err: string[] = [];
  return {
    err,
    io: {
      out: () => undefined,
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => {
        throw new Error("no input");
      },
    },
  };
};

const horizonPaying = (treasury: string, to: string[]): Horizon.Server =>
  ({
    payments: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({
            call: async () => ({
              records: to.map((t) => ({ type: "payment", from: treasury, to: t })),
              next: async () => ({ records: [] }),
            }),
          }),
        }),
      }),
    }),
  }) as unknown as Horizon.Server;

/** A pool that answers the executed-proposals list (empty) and has no books for the treasury. */
const poolWithoutBooks = (): PoolClient =>
  ({
    list: async () => ({ items: [] }),
    bookStatus: async () => {
      throw new Error("The pool keeps no books for this treasury.");
    },
  }) as unknown as PoolClient;

function payout(treasury: string, to: string): Proposal {
  return createClassicPayout({
    account: treasury,
    creator: Keypair.random().publicKey(),
    accountSequence: "100",
    lines: [{ to, amount: "5" }],
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: NOW,
  });
}

test("M4: the payee check an approver runs names a look-alike, a first-time payee and a guard that could not run", async () => {
  const treasury = Keypair.random().publicKey();
  const known = Keypair.random().publicKey();
  // A real look-alike needs 40 bits of mining; the window is narrowed, as the live checks do.
  let impostor = Keypair.random().publicKey();
  while (!lookalike(known, impostor, 2, 2)) impostor = Keypair.random().publicKey();
  const out = quiet();
  const ctx = makeContext(
    { pool: "http://pool.test" },
    out.io,
    {},
    {
      now: () => NOW,
      client: () => poolWithoutBooks(),
      horizon: () => horizonPaying(treasury, [known]),
    },
  );
  const dir = mkdtempSync(join(tmpdir(), "carried-payee-test-"));
  try {
    const r = await checkProposalPayees(ctx, payout(treasury, impostor), {
      payeesDir: dir,
      lookalike: "2,2",
    });
    assert.deepEqual(r.firstPayees, [impostor]);
    assert.equal(r.critical.length, 1);
    assert.equal(r.critical[0]?.code, "lookalike");
    assert.equal(r.critical[0]?.address, impostor);
    assert.match(r.critical[0]?.message ?? "", new RegExp(known));
    assert.equal(r.critical[0]?.critical, true);
    assert.deepEqual(r.unavailable, [
      "dust guard unavailable: The pool keeps no books for this treasury.",
    ]);
    // A payee the treasury has paid is not a first payment.
    const again = await checkProposalPayees(ctx, payout(treasury, known), { payeesDir: dir });
    assert.deepEqual(again.firstPayees, []);
    assert.equal(again.critical.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M3: a dust guard that cannot run says so instead of returning an empty list silently", async () => {
  const out = quiet();
  const ctx = makeContext(
    { pool: "http://pool.test" },
    out.io,
    {},
    { now: () => NOW, client: () => poolWithoutBooks() },
  );
  assert.deepEqual(await dustSendersOf(ctx, Keypair.random().publicKey()), []);
  assert.match(out.err.join(""), /dust guard unavailable: The pool keeps no books/);
});

test("X16: the payee book never writes outside its directory, whatever the treasury argument says", () => {
  const dir = mkdtempSync(join(tmpdir(), "carried-book-path-"));
  try {
    for (const bad of ["../../etc/x", "G/../x", "GABC"]) {
      assert.throws(() => loadBook(dir, "testnet", bad), /not a treasury address/);
    }
    assert.throws(() => loadBook(dir, "../testnet", Keypair.random().publicKey()), /network name/);
    const t = Keypair.random().publicKey();
    saveBook(dir, withPayee(loadBook(dir, "testnet", t), Keypair.random().publicKey(), "Ana", 1));
    assert.throws(
      () => withPayee(loadBook(dir, "testnet", t), Keypair.random().publicKey(), "Ana\u202e", 1),
      /hidden or control/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("X12: a file and --payee entries share one numbering", () => {
  const dir = mkdtempSync(join(tmpdir(), "carried-list-"));
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "p.csv");
    const a = Keypair.random().publicKey();
    const b = Keypair.random().publicKey();
    writeFileSync(file, `# a comment\n\n${a},1\n`);
    const lines = readPayees({ "payees-file": file, payee: [`${b}:2`] }, "classic");
    assert.deepEqual(
      lines.map((l) => l.line),
      [3, 5],
    );
    assert.equal(new Set(lines.map((l) => l.line)).size, lines.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M5: carried propose is refused with --offline, with what to do instead", async () => {
  const out = quiet();
  const ctx = makeContext({ offline: true }, out.io, {});
  await assert.rejects(
    () => propose.run({ positionals: ["classic"], options: {} } as never, ctx),
    (e: Error) =>
      /cannot run with --offline/.test(e.message) && /carried preflight/.test(e.message),
  );
});
