import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PoolError, readOpenProposals } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { slots } from "./commands/slots.js";
import { watch } from "./commands/watch.js";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";
import { openSlots } from "./payout.js";
import { fetchProposal, privateReadsHint } from "./private-hint.js";
import { poolKey, saveReadToken } from "./read-tokens.js";

const NOW = 1_800_000_000;
const POOL = "http://pool.test";
const treasury = StrKey.encodeContract(Buffer.alloc(32, 4));
const other = StrKey.encodeContract(Buffer.alloc(32, 5));
const proposal = "ab".repeat(32);
const TOKEN = `mcr_${"1".repeat(16)}_${"2".repeat(64)}`;

function rig(
  t: { after: (f: () => void) => void },
  client: Record<string, unknown>,
  env: Record<string, string> = {},
  horizon?: unknown,
) {
  const dir = mkdtempSync(join(tmpdir(), "carried-hint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (x) => void out.push(x),
    err: (x) => void err.push(x),
    terminal: undefined,
    stdinLine: async () => "",
  };
  const ctx = makeContext(
    { pool: POOL },
    io,
    { CARRIED_STATE_DIR: dir, ...env },
    {
      now: () => NOW,
      client: () => client as never,
      ...(horizon ? { horizon: () => horizon as never } : {}),
    },
  );
  const hold = (forTreasury: string, pool = POOL): void =>
    saveReadToken(
      dir,
      {
        pool: poolKey(pool),
        network: "testnet",
        treasury: forTreasury,
        token: TOKEN,
        id: "1".repeat(16),
        issuer: "G",
        issuedAt: NOW,
        expiresAt: NOW + 1000,
      },
      NOW,
    );
  return { ctx, out, err, hold };
}

const hint = (err: string[]): boolean =>
  err.join("").includes("can also mean the treasury has private reads");

test("an empty answer for a treasury prints the hint once, with the command to keep a token", (t) => {
  const r = rig(t, {});
  privateReadsHint(r.ctx, treasury);
  assert.equal(r.err.length, 1);
  assert.ok(hint(r.err));
  assert.match(r.err[0] ?? "", new RegExp(`carried treasury read-token save ${treasury}`));
  assert.equal(r.out.length, 0);
});

test("no hint when a token is held for that treasury, or for the pool when only an id was read", (t) => {
  const r = rig(t, {});
  r.hold(treasury);
  privateReadsHint(r.ctx, treasury);
  privateReadsHint(r.ctx);
  assert.equal(r.err.length, 0);
  // A token for another treasury says nothing about this one, and one for another pool nothing about this pool.
  privateReadsHint(r.ctx, other);
  assert.equal(r.err.length, 1);
  const elsewhere = rig(t, {});
  elsewhere.hold(treasury, "http://another.test");
  privateReadsHint(elsewhere.ctx);
  assert.equal(elsewhere.err.length, 1);
});

test("a proposal id the pool does not have gives the hint, and another failure does not", async (t) => {
  const missing = rig(t, {
    fetch: async () => {
      throw new PoolError("not_found", "No proposal has this id.");
    },
  });
  await assert.rejects(fetchProposal(missing.ctx, missing.ctx.client(), proposal), /No proposal/);
  assert.ok(hint(missing.err));
  const down = rig(t, {
    fetch: async () => {
      throw new PoolError("chain_unavailable", "down");
    },
  });
  await assert.rejects(fetchProposal(down.ctx, down.ctx.client(), proposal), /down/);
  assert.equal(down.err.length, 0);
  const held = rig(t, {
    fetch: async () => {
      throw new PoolError("not_found", "No proposal has this id.");
    },
  });
  held.hold(treasury);
  await assert.rejects(fetchProposal(held.ctx, held.ctx.client(), proposal));
  assert.equal(held.err.length, 0);
});

const emptyAccount = {
  loadAccount: async () => ({
    accountId: () => treasury,
    sequenceNumber: () => "7",
    signers: [],
    thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 },
  }),
};

test("no events and no open slots give the hint, and open proposals do not", async (t) => {
  const watched = rig(t, { events: async () => ({ items: [] }) });
  assert.equal(
    await watch.run({ positionals: [treasury], options: { once: true } } as never, watched.ctx),
    0,
  );
  assert.ok(hint(watched.err));
  assert.match(watched.err.join(""), /No events yet/);
  const nothing = rig(
    t,
    { listAll: async () => ({ items: [], truncated: false }) },
    {},
    emptyAccount,
  );
  await slots.run({ positionals: [], options: { treasury } } as never, nothing.ctx);
  assert.ok(hint(nothing.err));
  const some = rig(t, {
    listAll: async () => ({ items: [{ id: proposal }], truncated: false }),
    fetch: async () => ({ proposal: { kind: "classic" } }),
  });
  await readOpenProposals(some.ctx.client(false), treasury);
  assert.equal(some.err.length, 0);
});

test("a list that feeds another step stays silent when it is empty", async (t) => {
  const client = {
    listAll: async () => ({ items: [], truncated: false }),
    events: async () => ({ items: [] }),
  };
  const open = rig(t, client, {}, emptyAccount);
  assert.deepEqual(await readOpenProposals(open.ctx.client(false), treasury), {
    proposals: [],
    cut: false,
  });
  const slotted = await openSlots(open.ctx, treasury, { withClosed: true });
  assert.equal(slotted.chunks.length, 0);
  assert.equal(open.err.length, 0);
});
