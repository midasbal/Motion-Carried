import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addApprovalSession,
  createClassicPayout,
  openProposal,
  type PoolClient,
  type PoolProposal,
  type Proposal,
  type ProposalDraft,
  signClassic,
  TESTNET,
} from "@motion-carried/core";
import { type Horizon, Keypair, type xdr } from "@stellar/stellar-sdk";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { governClassic } from "./govern-classic.js";

const NOW = 1_800_000_000;
const treasury = Keypair.random();
const members = [Keypair.random(), Keypair.random(), Keypair.random()];
const stranger = Keypair.random().publicKey();

function horizonOf(
  signers: readonly Keypair[],
  thresholds = { low: 1, med: 2, high: 2 },
  sequence = "100",
): Horizon.Server {
  return {
    loadAccount: async () => ({
      accountId: () => treasury.publicKey(),
      sequenceNumber: () => sequence,
      signers: [
        { key: treasury.publicKey(), weight: 0, type: "ed25519_public_key" },
        ...signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      ],
      thresholds: {
        low_threshold: thresholds.low,
        med_threshold: thresholds.med,
        high_threshold: thresholds.high,
      },
      balances: [
        { asset_type: "native", balance: "500.0000000", selling_liabilities: "0.0000000" },
      ],
      subentry_count: 3,
      num_sponsoring: 0,
      num_sponsored: 0,
    }),
  } as unknown as Horizon.Server;
}

async function payoutOn(seq: string, by: readonly Keypair[]): Promise<Proposal> {
  let p = openProposal(
    createClassicPayout({
      account: treasury.publicKey(),
      creator: (members[0] as Keypair).publicKey(),
      accountSequence: seq,
      lines: [{ to: Keypair.random().publicKey(), amount: "5" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
      label: "Rent",
    }),
    NOW,
  );
  for (const k of by) {
    p = await addApprovalSession(
      p,
      {
        signer: k.publicKey(),
        approvals: p.chunks.map((c) => ({
          scheme: "classic" as const,
          signature: signClassic(c.signable as never, k),
        })),
      },
      { now: NOW },
    );
  }
  return p;
}

function poolOf(open: readonly Proposal[], created: ProposalDraft[] = []): PoolClient {
  const view = (p: Proposal): PoolProposal => ({
    proposal: p,
    proof: { kind: "approval", signer: "x" },
    version: 1,
    serverTime: NOW,
  });
  return {
    list: async (_t: string, o: { status?: unknown }) => ({
      items: o.status === "open" ? open.map((p) => ({ id: p.id })) : [],
    }),
    listAll: async (_t: string, o: { status?: unknown }) => ({
      items: o.status === "open" ? open.map((p) => ({ id: p.id })) : [],
      truncated: false,
    }),
    get: async (id: string) => ({
      unchanged: false,
      view: view(open.find((p) => p.id === id) as Proposal),
    }),
    fetch: async (id: string) => view(open.find((p) => p.id === id) as Proposal),
    create: async (draft: ProposalDraft) => {
      created.push(draft);
      return view({ id: draft.id, status: "open" } as unknown as Proposal);
    },
  } as unknown as PoolClient;
}

function quiet(
  ask?: (q: string) => Promise<string>,
  stdin: string[] = [],
): { io: Io; err: string[]; out: string[] } {
  const err: string[] = [];
  const out: string[] = [];
  return {
    err,
    out,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: ask ? { ask } : undefined,
      stdinLine: async () => {
        const l = stdin.shift();
        if (l === undefined) throw new Error("no input");
        return l;
      },
    },
  };
}

const ctxFor = (
  t: ReturnType<typeof quiet>,
  horizon: Horizon.Server,
  pool: PoolClient,
  json = false,
) =>
  makeContext(
    { pool: "http://pool.test", json },
    t.io,
    {},
    { now: () => NOW + 10, client: () => pool, horizon: () => horizon },
  );

const argsOf = (positionals: string[], options: Record<string, unknown>) =>
  ({ positionals, options }) as never;

test("dry run: the preview names the sequence kill, the open proposal's lost approval and who must approve; nothing is created", async () => {
  // A payout on the next number (101) approved by two members, one of whom the change removes.
  const onNext = await payoutOn("100", [members[0] as Keypair, members[1] as Keypair]);
  const created: ProposalDraft[] = [];
  const t = quiet();
  const ctx = ctxFor(t, horizonOf(members), poolOf([onNext], created), true);
  const status = await governClassic.run(
    argsOf([treasury.publicKey()], {
      "remove-signer": [(members[1] as Keypair).publicKey()],
      high: 1,
      medium: 1,
      "dry-run": true,
    }),
    ctx,
  );
  assert.equal(status, 0);
  assert.equal(created.length, 0);
  const text = t.err.join("");
  assert.match(text, /Who must approve: A change of signers needs weight 2/);
  assert.match(text, /2 of the 3 signers must approve/);
  assert.match(text, /shares sequence number 101 with/);
  assert.match(text, /killed-by-sequence/);
  assert.match(text, /--after-open/);
  assert.match(text, /Remove signer/);
  const data = JSON.parse(t.out.join("")) as {
    dryRun: boolean;
    sequence: string;
    kills: unknown[];
  };
  assert.equal(data.dryRun, true);
  assert.equal(data.sequence, "101");
  assert.equal(data.kills.length, 1);
});

test("a change that locks the account is refused outright and creates nothing", async () => {
  const created: ProposalDraft[] = [];
  const t = quiet();
  const ctx = ctxFor(t, horizonOf(members), poolOf([], created));
  await assert.rejects(
    governClassic.run(argsOf([treasury.publicKey()], { high: 4, "dry-run": true }), ctx),
    /Refused, nothing was created:[\s\S]*changing signers needs 4/,
  );
  await assert.rejects(
    governClassic.run(
      argsOf([treasury.publicKey()], { "add-signer": [`${stranger}:0`], "dry-run": true }),
      ctx,
    ),
    /use --remove-signer/,
  );
  assert.equal(created.length, 0);
});

test("nothing to change, or a bad address, is a usage error with an example", async () => {
  const ctx = ctxFor(quiet(), horizonOf(members), poolOf([]));
  await assert.rejects(
    governClassic.run(argsOf([treasury.publicKey()], {}), ctx),
    /Say what to change/,
  );
  await assert.rejects(governClassic.run(argsOf(["nope"], { high: 2 }), ctx), /G address/);
  await assert.rejects(
    governClassic.run(argsOf([treasury.publicKey()], { "add-signer": ["GABC:1"] }), ctx),
    /KEY:WEIGHT/,
  );
});

test("a critical finding refuses --yes and --expect: the id has to be typed on a terminal", async () => {
  // Three signers, high 2: raising high to 3 leaves every key needed.
  for (const flag of [{ yes: true }, { expect: "aaaaaaaaaaaa" }]) {
    const created: ProposalDraft[] = [];
    const t = quiet();
    const ctx = ctxFor(t, horizonOf(members), poolOf([], created));
    await assert.rejects(
      governClassic.run(
        argsOf([treasury.publicKey()], { high: 3, "key-stdin": true, ...flag }),
        ctx,
      ),
      /neither --yes nor --expect is accepted/,
    );
    assert.equal(created.length, 0);
  }
});

test("a governance proposal needs the typed id; --yes is refused; once typed it is created on the next sequence number as one transaction", async () => {
  const created: ProposalDraft[] = [];
  // Not critical: 2-of-3 stays 2-of-4 after adding a signer.
  const options = { "add-signer": [`${stranger}:1`], "key-stdin": true };
  const secret = Keypair.random().secret();
  const refusedYes = quiet(undefined, [secret]);
  await assert.rejects(
    governClassic.run(
      argsOf([treasury.publicKey()], { ...options, yes: true }),
      ctxFor(refusedYes, horizonOf(members), poolOf([], created)),
    ),
    /--yes is not accepted/,
  );
  assert.equal(created.length, 0);
  // Typing something else stops.
  const wrong = quiet(async () => "nope", [Keypair.random().secret()]);
  await assert.rejects(
    governClassic.run(
      argsOf([treasury.publicKey()], options),
      ctxFor(wrong, horizonOf(members), poolOf([], created)),
    ),
    /Nothing was signed or sent/,
  );
  assert.equal(created.length, 0);
  // Typing the id shown goes through.
  const asked: string[] = [];
  const ok = quiet(
    async (q) => {
      asked.push(q);
      return /Type (\S+) to propose/.exec(q)?.[1] ?? "";
    },
    [Keypair.random().secret()],
  );
  const status = await governClassic.run(
    argsOf([treasury.publicKey()], { ...options, "add-signer": [`${stranger}:1`] }),
    ctxFor(ok, horizonOf(members), poolOf([], created)),
  );
  assert.equal(status, 0);
  assert.equal(created.length, 1);
  const draft = created[0] as ProposalDraft;
  assert.equal(draft.chunks.length, 1);
  const chunk = draft.chunks[0] as unknown as { sequence: string; txXdr: string };
  assert.equal(chunk.sequence, "101");
  assert.match(ok.err.join(""), /Add signer/);
  assert.match(ok.out.join(""), /It needs weight 2 of the current signers/);
  const { TransactionBuilder } = await import("@stellar/stellar-sdk");
  const tx = TransactionBuilder.fromXDR(chunk.txXdr, TESTNET.passphrase);
  assert.equal((tx as unknown as { operations: xdr.Operation[] }).operations.length, 1);
});

test("--expect names the change id the dry run prints: a wrong one stops, the right one creates", async () => {
  const dry = quiet();
  const options = { "add-signer": [`${stranger}:1`], "key-stdin": true };
  await governClassic.run(
    argsOf([treasury.publicKey()], { ...options, "dry-run": true }),
    ctxFor(dry, horizonOf(members), poolOf([]), true),
  );
  const changeId = (JSON.parse(dry.out.join("")) as { changeId: string }).changeId;
  assert.match(changeId, /^[0-9a-f]{12}$/);
  assert.match(dry.err.join(""), new RegExp(`change id ${changeId}`));
  const created: ProposalDraft[] = [];
  await assert.rejects(
    governClassic.run(
      argsOf([treasury.publicKey()], { ...options, expect: "ffffffffffff" }),
      ctxFor(
        quiet(undefined, [Keypair.random().secret()]),
        horizonOf(members),
        poolOf([], created),
      ),
    ),
    /this change is/,
  );
  assert.equal(created.length, 0);
  const status = await governClassic.run(
    argsOf([treasury.publicKey()], { ...options, expect: changeId }),
    ctxFor(quiet(undefined, [Keypair.random().secret()]), horizonOf(members), poolOf([], created)),
  );
  assert.equal(status, 0);
  assert.equal(created.length, 1);
  // A different change has a different id.
  const other = quiet();
  await governClassic.run(
    argsOf([treasury.publicKey()], { "add-signer": [`${stranger}:2`], "dry-run": true }),
    ctxFor(other, horizonOf(members), poolOf([]), true),
  );
  assert.notEqual((JSON.parse(other.out.join("")) as { changeId: string }).changeId, changeId);
});

test("the change id is a hash of the whole transaction: the same change with another fee is another id", async () => {
  const idWith = async (extra: Record<string, unknown>): Promise<string> => {
    const t = quiet();
    await governClassic.run(
      argsOf([treasury.publicKey()], {
        "add-signer": [`${stranger}:1`],
        "dry-run": true,
        ...extra,
      }),
      ctxFor(t, horizonOf(members), poolOf([]), true),
    );
    return (JSON.parse(t.out.join("")) as { changeId: string }).changeId;
  };
  const cheap = await idWith({ fee: "100" });
  assert.equal(await idWith({ fee: "100" }), cheap);
  assert.notEqual(await idWith({ fee: "250" }), cheap);

  const t = quiet();
  await assert.rejects(
    governClassic.run(
      argsOf([treasury.publicKey()], {
        "add-signer": [`${stranger}:1`],
        fee: "250",
        expect: cheap,
      }),
      ctxFor(t, horizonOf(members), poolOf([]), true),
    ),
    /at a fee of 250 stroops per operation.*pin --fee N, the fee the dry run printed/,
  );
  const shown = quiet();
  await governClassic.run(
    argsOf([treasury.publicKey()], {
      "add-signer": [`${stranger}:1`],
      "dry-run": true,
      fee: "100",
    }),
    ctxFor(shown, horizonOf(members), poolOf([]), true),
  );
  assert.match(
    shown.err.join(""),
    /covers a fee of 100 stroops per operation: to use this id in a later run, pin the fee with --fee 100/,
  );
});

test("built after the open proposals it takes the number above them and kills none", async () => {
  const onNext = await payoutOn("100", [members[0] as Keypair]);
  const t = quiet();
  const ctx = ctxFor(t, horizonOf(members), poolOf([onNext]), true);
  await governClassic.run(
    argsOf([treasury.publicKey()], { low: 2, "after-open": true, "dry-run": true }),
    ctx,
  );
  const data = JSON.parse(t.out.join("")) as { sequence: string; kills: unknown[] };
  assert.equal(data.sequence, "102");
  assert.equal(data.kills.length, 0);
  assert.match(t.err.join(""), /runs before the change/);
});

/** A pool whose plain list is cut at one page of 50, as the real one is, and whose `listAll` follows every page. */
function pagedPool(
  open: readonly Proposal[],
  more: { invalidated?: readonly Proposal[]; truncated?: boolean } = {},
): PoolClient {
  const base = poolOf([...open, ...(more.invalidated ?? [])]) as unknown as Record<string, unknown>;
  const ids = (xs: readonly Proposal[]): { id: string }[] => xs.map((p) => ({ id: p.id }));
  return {
    ...base,
    list: async (_t: string, o: { status?: unknown }) => ({
      items: o.status === "open" ? ids(open).slice(0, 50) : ids(more.invalidated ?? []),
    }),
    listAll: async (_t: string, o: { status?: unknown }) => ({
      items: o.status === "open" ? ids(open) : ids(more.invalidated ?? []),
      truncated: o.status === "open" && more.truncated === true,
    }),
  } as unknown as PoolClient;
}

test("the preview judges every open proposal, not the first fifty, and says when the list was cut", async () => {
  const many: Proposal[] = [];
  for (let i = 0; i < 55; i++) many.push(await payoutOn(String(110 + i), []));
  const run = async (pool: PoolClient): Promise<{ text: string; impact: unknown[] }> => {
    const t = quiet();
    await governClassic.run(
      argsOf([treasury.publicKey()], { "add-signer": [`${stranger}:1`], "dry-run": true }),
      ctxFor(t, horizonOf(members), pool, true),
    );
    return {
      text: t.err.join(""),
      impact: (JSON.parse(t.out.join("")) as { impact: unknown[] }).impact,
    };
  };
  const all = await run(pagedPool(many));
  assert.equal(all.impact.length, 55);
  assert.doesNotMatch(all.text, /more open proposals than this reads/);
  const cut = await run(pagedPool(many, { truncated: true }));
  assert.match(cut.text, /more open proposals than this reads/);
});

test("a cancelled proposal whose signed copy is still valid is named when the change takes its number", async () => {
  const cancelled = await payoutOn("100", []);
  const t = quiet();
  await governClassic.run(
    argsOf([treasury.publicKey()], { "add-signer": [`${stranger}:1`], "dry-run": true }),
    ctxFor(t, horizonOf(members), pagedPool([], { invalidated: [cancelled] }), true),
  );
  const text = t.err.join("");
  assert.match(
    text,
    /shares sequence number 101 with .* \(cancelled, its signed copy is still valid\)/,
  );
  assert.doesNotMatch(text, /nothing is killed/);
});

test("a pool that cannot be read stops the change before anything is created, and says why", async () => {
  const down = {
    ...(poolOf([]) as unknown as Record<string, unknown>),
    listAll: async () => {
      throw new Error("fetch failed");
    },
  } as unknown as PoolClient;
  await assert.rejects(
    governClassic.run(
      argsOf([treasury.publicKey()], { "add-signer": [`${stranger}:1`], "dry-run": true }),
      ctxFor(quiet(), horizonOf(members), down),
    ),
    /The pool could not be read \(fetch failed\)[\s\S]*Nothing was created/,
  );
});
