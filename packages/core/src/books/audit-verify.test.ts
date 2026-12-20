import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Address,
  Asset,
  hash,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  type AuditPack,
  annotateStatement,
  buildAuditPack,
  verificationSummary,
  verifyAuditPack,
} from "./audit.js";
import type { HorizonEffect, HorizonTransaction } from "./effects.js";
import { collectProvenance } from "./enrich.js";
import type { JsonRpc } from "./read.js";
import { readClassicBalances, scanClassicAccount } from "./read.js";
import { type ChainRecording, replayHorizon, replayRpc } from "./replay.js";
import { buildStatement, type Statement } from "./statement.js";

const PASS = Networks.TESTNET;
const NOBODY = { ed25519: [], webauthn: [] };

/**
 * A classic account made at ledger 1000 with 100 XLM, which received 50 from someone at 1010, paid
 * 50 away at 1020 and 7 at 1030. Its payments carry real envelopes signed by its own key, so the
 * approvers can be recovered the way they are on the real chain.
 */
function chain() {
  const key = Keypair.random();
  const account = key.publicKey();
  const other = Keypair.random().publicKey();
  const funder = Keypair.random().publicKey();
  const effects: HorizonEffect[] = [];
  const transactions: HorizonTransaction[] = [];
  const toid = (ledger: number): bigint => (BigInt(ledger) << 32n) | (1n << 12n);
  const when = "2026-01-01T00:00:00Z";
  const add = (
    ledger: number,
    feeAccount: string,
    effect: Partial<HorizonEffect>,
    envelope?: string,
    hashHex?: string,
  ) => {
    const t = toid(ledger);
    transactions.push({
      hash: hashHex ?? String(ledger).padStart(64, "0"),
      paging_token: t.toString(),
      successful: true,
      ledger,
      created_at: when,
      fee_account: feeAccount,
      fee_charged: "100",
      source_account: feeAccount,
      ...(envelope ? { envelope_xdr: envelope } : {}),
    });
    effects.push({
      id: "x",
      paging_token: `${t + 1n}-1`,
      account,
      created_at: when,
      ...effect,
    } as HorizonEffect);
  };
  const pay = (ledger: number, amount: string, seq: string) => {
    const tx = new TransactionBuilder(new Account(account, seq), {
      fee: "100",
      networkPassphrase: PASS,
    })
      .addOperation(Operation.payment({ destination: other, asset: Asset.native(), amount }))
      .setTimeout(0)
      .build();
    tx.sign(key);
    add(
      ledger,
      account,
      { type: "account_debited", amount, asset_type: "native" },
      tx.toXDR(),
      Buffer.from(tx.hash()).toString("hex"),
    );
  };
  add(1000, funder, { type: "account_created", starting_balance: "100.0000000" });
  add(1010, other, { type: "account_credited", amount: "50.0000000", asset_type: "native" });
  pay(1020, "50.0000000", "1");
  pay(1030, "7.0000000", "2");
  // 100 + 50 - 50 - 7 - two fees of 100 stroops
  const rec: ChainRecording = {
    tip: { latest: 2000, elder: 1 },
    accounts: {
      [account]: {
        effects,
        transactions,
        balances: [{ asset_type: "native", balance: "92.9999800" }],
        last_modified_ledger: 1030,
        events: [],
      },
    },
    operations: {},
  };
  return {
    account,
    other,
    rec,
    deps: { horizon: replayHorizon(rec), passphrase: PASS, verifiers: NOBODY },
  };
}

type World = ReturnType<typeof chain>;

async function honest(w: World) {
  const h = w.deps.horizon;
  const scan = await scanClassicAccount(h, w.account);
  const bal = await readClassicBalances(h, w.account);
  const st = buildStatement({
    network: "testnet",
    treasury: w.account,
    kind: "classic",
    movements: scan.movements,
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: scan.throughLedger, gaps: scan.gaps },
    chain: bal.balances,
    builtAt: 0,
  });
  const got = await collectProvenance(
    { horizon: h, passphrase: PASS, verifiers: NOBODY },
    st,
    scan.authority,
  );
  return { scan, st, provenance: got.provenance };
}

const packOf = (
  st: Statement,
  provenance: AuditPack["provenance"],
  proposals: AuditPack["proposals"] = [],
) =>
  buildAuditPack({
    statement: annotateStatement(st, provenance, new Map()),
    provenance,
    proposals,
    createdAt: 1_800_000_000,
  });
const by = (v: { checks: readonly { id: string; status: string }[] }, id: string) =>
  v.checks.find((c) => c.id === id)?.status;
const rebuilt = (pack: AuditPack, edit: (p: AuditPack) => void): AuditPack => {
  const copy = JSON.parse(JSON.stringify(pack)) as AuditPack;
  edit(copy);
  return buildAuditPack({
    statement: copy.statement,
    provenance: copy.provenance,
    proposals: copy.proposals,
    createdAt: copy.createdAt,
  });
};

test("an honest pack of a classic account passes every check against the chain", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  assert.equal(st.proven, true);
  const v = await verifyAuditPack(packOf(st, provenance), w.deps);
  assert.equal(v.ok, true, JSON.stringify(v.checks));
  assert.equal(by(v, "opening"), "holds");
  assert.equal(by(v, "movements"), "holds");
  assert.equal(by(v, "balance-now"), "holds");
  assert.equal(by(v, "approvers"), "holds");
  assert.match(verificationSummary(v), /every check could be made|could not be made/);
});

test("a pack that moves its opening forward to hide earlier movements is refused, even when it adds up", async () => {
  const w = chain();
  const { scan, st } = await honest(w);
  // Hide the 50 that arrived and left again (ledgers 1010 and 1020), and say the account opened at
  // zero at the end of ledger 1020. Every sum still adds up; only the opening is not true.
  const hidden = scan.movements.filter((m) => m.ledger < 1010 || m.ledger > 1020);
  const bal = await readClassicBalances(w.deps.horizon, w.account);
  const forged = buildStatement({
    network: "testnet",
    treasury: w.account,
    kind: "classic",
    movements: hidden.filter((m) => m.ledger > 1020),
    opening: { ledger: 1020, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1021, throughLedger: scan.throughLedger, gaps: scan.gaps },
    chain: bal.balances,
    builtAt: 0,
  });
  assert.ok(st.proven);
  const v = await verifyAuditPack(packOf(forged, []), w.deps);
  assert.equal(by(v, "opening"), "failed", JSON.stringify(v.checks));
  assert.equal(v.ok, false);
});

test("an opening that was only stated is reported as not checked, and the summary says so", async () => {
  const w = chain();
  const { scan } = await honest(w);
  const bal = await readClassicBalances(w.deps.horizon, w.account);
  const later = scan.movements.filter((m) => m.ledger > 1020);
  const st = buildStatement({
    network: "testnet",
    treasury: w.account,
    kind: "classic",
    movements: later,
    opening: { ledger: 1020, balances: { native: "999999900" }, kind: "stated" },
    coverage: { fromLedger: 1021, throughLedger: scan.throughLedger, gaps: scan.gaps },
    chain: bal.balances,
    builtAt: 0,
  });
  const v = await verifyAuditPack(packOf(st, []), w.deps);
  assert.equal(by(v, "opening"), "cannot-check");
  assert.equal(v.ok, true, JSON.stringify(v.checks));
  assert.match(verificationSummary(v), /opening was not shown from the chain/);
});

test("an edited approver on a payment line fails, and so does one that is not the pack's own record", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  const stranger = Keypair.random().publicKey();
  const swapped = rebuilt(pack, (p) => {
    const line = p.statement.assets[0]?.lines.find((l) => l.approvers);
    assert.ok(line?.approvers?.[0]);
    (line.approvers[0] as { signer: string }).signer = stranger;
  });
  const v = await verifyAuditPack(swapped, w.deps);
  assert.equal(by(v, "approvers"), "failed");
  const recordEdited = rebuilt(pack, (p) => {
    const rec = p.provenance[0];
    assert.ok(rec?.approvers[0]);
    (rec.approvers[0] as { signer: string }).signer = stranger;
  });
  assert.equal(by(await verifyAuditPack(recordEdited, w.deps), "approvers"), "failed");
});

test("an outgoing transaction with no approver record is said to be unchecked, never passed", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance.slice(1));
  const v = await verifyAuditPack(pack, w.deps);
  const hit = v.checks.find((c) => c.id === "approvers");
  assert.equal(hit?.status, "cannot-check");
  assert.match(hit?.text ?? "", /1 outgoing transaction has no approver record/);
  assert.equal(v.ok, true);
});

test("a payment that names a proposal must find it in the pack, and the proposal must have sent that transaction", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const outgoing = st.assets[0]?.lines.find(
    (l) => BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee",
  );
  assert.ok(outgoing);
  const links = new Map([
    [outgoing.movement.txHash, { id: "11111111-1111-4111-8111-111111111111" }],
  ]);
  const annotated = annotateStatement(st, provenance, links);
  const absent = buildAuditPack({ statement: annotated, provenance, proposals: [], createdAt: 1 });
  assert.equal(by(await verifyAuditPack(absent, w.deps), "links"), "failed");
  // The bundle is only as large as the link check reads: its own verification is a separate check.
  const bundle = (txHash: string, treasury = w.account) =>
    ({
      proposal: {
        id: "11111111-1111-4111-8111-111111111111",
        treasury,
        network: "testnet",
        chunks: [{ txHash }],
      },
    }) as unknown as AuditPack["proposals"][number];
  const right = buildAuditPack({
    statement: annotated,
    provenance,
    proposals: [bundle(outgoing.movement.txHash)],
    createdAt: 1,
  });
  assert.equal(by(await verifyAuditPack(right, w.deps), "links"), "holds");
  const other = buildAuditPack({
    statement: annotated,
    provenance,
    proposals: [bundle("f".repeat(64))],
    createdAt: 1,
  });
  assert.equal(by(await verifyAuditPack(other, w.deps), "links"), "failed");
  const elsewhere = buildAuditPack({
    statement: annotated,
    provenance,
    proposals: [bundle(outgoing.movement.txHash, Keypair.random().publicKey())],
    createdAt: 1,
  });
  assert.equal(by(await verifyAuditPack(elsewhere, w.deps), "links"), "failed");
});

// ------------------------------------------------------------------ a smart treasury

function deployment() {
  const deployer = Keypair.random();
  const salt = Buffer.alloc(32, 7);
  const tx = new TransactionBuilder(new Account(deployer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: PASS,
  })
    .addOperation(
      Operation.createCustomContract({
        address: new Address(deployer.publicKey()),
        wasmHash: Buffer.alloc(32, 9),
        salt,
      }),
    )
    .setTimeout(0)
    .build();
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(PASS)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployer.publicKey()).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return { id: StrKey.encodeContract(hash(preimage.toXDR())), envelope: tx.toXDR() };
}

function smartPack(opts: { creationLedger: number; opening: number; from: number; tx?: string }) {
  const d = deployment();
  const st = buildStatement({
    network: "testnet",
    treasury: d.id,
    kind: "smart",
    movements: [],
    opening: {
      ledger: opts.opening,
      balances: {},
      kind: "creation",
      ...(opts.tx === "" ? {} : { creationTx: opts.tx ?? "ab".repeat(32) }),
    },
    coverage: { fromLedger: opts.from, throughLedger: 900, gaps: [] },
    chain: [],
    builtAt: 0,
  });
  const events = replayRpc([], { latestLedger: 900, oldestLedger: 100 });
  const rpc: JsonRpc = {
    url: events.url,
    async call<T>(method: string, params?: unknown): Promise<T> {
      if (method === "getTransaction") {
        return { status: "SUCCESS", ledger: opts.creationLedger, envelopeXdr: d.envelope } as T;
      }
      return events.call<T>(method, params);
    },
  };
  const w = chain();
  return { pack: packOf(st, []), deps: { ...w.deps, rpc } };
}

test("a smart treasury's opening is shown from its creation transaction, one ledger before the movements start", async () => {
  const good = smartPack({ creationLedger: 500, opening: 499, from: 500 });
  assert.equal(by(await verifyAuditPack(good.pack, good.deps), "opening"), "holds");
  const moved = smartPack({ creationLedger: 500, opening: 700, from: 701 });
  assert.equal(by(await verifyAuditPack(moved.pack, moved.deps), "opening"), "failed");
  const unnamed = smartPack({ creationLedger: 500, opening: 499, from: 500, tx: "" });
  assert.equal(by(await verifyAuditPack(unnamed.pack, unnamed.deps), "opening"), "cannot-check");
});

test("a smart pack older than the RPC's window is reported as unchecked, not failed", async () => {
  const old = smartPack({ creationLedger: 50, opening: 49, from: 50 });
  const rpc = replayRpc([], { latestLedger: 900, oldestLedger: 600 });
  const v = await verifyAuditPack(old.pack, {
    ...old.deps,
    rpc: {
      url: rpc.url,
      call: (m, p) => (m === "getTransaction" ? old.deps.rpc.call(m, p) : rpc.call(m, p)),
    },
  });
  assert.equal(by(v, "movements"), "cannot-check", JSON.stringify(v.checks));
  assert.equal(by(v, "balance-now"), "cannot-check");
  assert.equal(
    v.checks.some((c) => c.status === "failed" && c.id !== "chain"),
    false,
  );
});
