import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Address,
  hash,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  type AuditPack,
  annotateStatement,
  buildAuditPack,
  checkFolded,
  verificationSummary,
  verifyAuditPack,
} from "./audit.js";
import { FOLD_LEDGERS } from "./fold.js";
import { by, chain, honest, PASS, packOf, rebuilt, tamperedPackPair } from "./pack-fixture.js";
import type { JsonRpc } from "./read.js";
import { readClassicBalances } from "./read.js";
import { replayRpc } from "./replay.js";
import { buildStatement } from "./statement.js";
import type { Movement } from "./types.js";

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

test("a pack whose payee was changed, with the digest recomputed, is refused and names the movement", async () => {
  const { world, honest: pack, tampered } = await tamperedPackPair();
  const v = await verifyAuditPack(tampered, world.deps);
  assert.equal(by(v, "movements"), "failed", JSON.stringify(v.checks));
  assert.equal(v.ok, false);
  const text = v.checks.find((c) => c.id === "movements")?.text ?? "";
  assert.match(text, /counterparty is G[A-Z0-9]+ in the pack and G[A-Z0-9]+ on the chain/);
  assert.equal(by(await verifyAuditPack(pack, world.deps), "movements"), "holds");
});

test("a changed kind, transaction or token on one movement also fails, each named", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  const fields: [string, string, RegExp][] = [
    ["txHash", "e".repeat(64), /transaction is /],
    ["kind", "swap", /kind is /],
    ["token", "CABC", /token is /],
  ];
  for (const [field, value, said] of fields) {
    const forged = rebuilt(pack, (p) => {
      const line = p.statement.assets[0]?.lines.find((l) => BigInt(l.movement.delta) < 0n);
      assert.ok(line);
      (line.movement as unknown as Record<string, string>)[field] = value;
    });
    const v = await verifyAuditPack(forged, w.deps);
    assert.equal(by(v, "movements"), "failed", field);
    assert.match(v.checks.find((c) => c.id === "movements")?.text ?? "", said, field);
  }
});

test("an honest pack of a treasury that received several dust transfers from one sender verifies, and a changed folded total does not", async () => {
  const w = chain(3);
  const { st, provenance } = await honest(w, true);
  const folded = st.assets.flatMap((a) => a.lines).filter((l) => l.movement.folded !== undefined);
  assert.equal(folded.length, 1, "the three one stroop transfers are one folded row");
  const pack = packOf(st, provenance);
  const v = await verifyAuditPack(pack, w.deps);
  assert.equal(by(v, "movements"), "holds", JSON.stringify(v.checks));
  assert.equal(v.ok, true, JSON.stringify(v.checks));
  assert.match(
    v.checks.find((c) => c.id === "movements")?.text ?? "",
    /folded row matches its transfers/,
  );
  // One stroop more in the folded row, with the digest recomputed: the total no longer matches.
  const forged = rebuilt(pack, (p) => {
    const line = p.statement.assets[0]?.lines.find((l) => l.movement.folded !== undefined);
    assert.ok(line);
    (line.movement as { delta: string }).delta = "4";
  });
  const bad = await verifyAuditPack(forged, w.deps);
  assert.equal(by(bad, "movements"), "failed");
  assert.match(
    bad.checks.find((c) => c.id === "movements")?.text ?? "",
    /folded transfers of native from G[A-Z0-9]+ on day 0: the pack has 3 adding up to 4/,
  );
  // A folded row for a sender that never sent is refused as well.
  const stranger = rebuilt(pack, (p) => {
    const line = p.statement.assets[0]?.lines.find((l) => l.movement.folded !== undefined);
    assert.ok(line);
    (line.movement as { counterparty: string }).counterparty = Keypair.random().publicKey();
  });
  assert.equal(by(await verifyAuditPack(stranger, w.deps), "movements"), "failed");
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

test("a folded row of a day that began before the chain read's first ledger is a cannot-check, never a failure of an honest pack", () => {
  const sender = Keypair.random().publicKey();
  const day = 373;
  const at = day * FOLD_LEDGERS + 10_000;
  const row = (id: string, ledger: number, delta: bigint, folded?: number): Movement => ({
    id,
    source: "events",
    ledger,
    closedAt: 0,
    txHash: id,
    asset: "native",
    delta,
    kind: "transfer",
    counterparty: sender,
    ...(folded ? { folded } : {}),
  });
  const packRow = row("fold:a", at + 3, 6003n, 3);
  const chainRows = [1, 2, 3].map((i) => row(`c${i}`, at + i, 2001n));
  // The read starts mid day: the day's first transfers may be before it.
  const partial = checkFolded([packRow], chainRows, at - 100);
  assert.deepEqual(partial.problems, []);
  assert.equal(partial.older, 1);
  assert.equal(partial.leftover.length, 0);
  // A read that covers the whole day compares them, and a total that is wrong is named.
  const whole = checkFolded([packRow], chainRows, day * FOLD_LEDGERS);
  assert.deepEqual(whole.problems, []);
  assert.equal(whole.older, 0);
  assert.equal(
    checkFolded([row("fold:a", at + 3, 6004n, 3)], chainRows, day * FOLD_LEDGERS).problems.length,
    1,
  );
});

test("transfers read in two syncs, a folded row for the first two and one plain row for the third, compare as the chain's three", () => {
  const sender = Keypair.random().publicKey();
  const day = 373;
  const at = day * FOLD_LEDGERS + 100;
  const row = (id: string, ledger: number, delta: bigint, folded?: number): Movement => ({
    id,
    source: "events",
    ledger,
    closedAt: 0,
    txHash: id,
    asset: "native",
    delta,
    kind: "transfer",
    counterparty: sender,
    ...(folded ? { folded } : {}),
  });
  // The plain row was matched by its id before this step, so the chain's other two are what is left.
  const left = [row("c1", at + 1, 2000n), row("c2", at + 2, 2001n)];
  const held = checkFolded([row("fold:a", at + 2, 4001n, 2)], left, day * FOLD_LEDGERS);
  assert.deepEqual(held.problems, []);
  assert.equal(held.older, 0);
  // A folded row that claims three where the chain has two is named.
  assert.equal(
    checkFolded([row("fold:a", at + 2, 4001n, 3)], left, day * FOLD_LEDGERS).problems.length,
    1,
  );
});
