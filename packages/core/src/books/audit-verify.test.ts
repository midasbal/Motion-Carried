import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  Account,
  Address,
  Asset,
  hash,
  Keypair,
  nativeToScVal,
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
  checkLinks,
  parseAuditPack,
  verificationSummary,
  verifyAuditPack,
} from "./audit.js";
import { movementsOfEvent, type RpcEvent } from "./events.js";
import { FOLD_LEDGERS } from "./fold.js";
import { by, chain, honest, PASS, packOf, rebuilt, tamperedPackPair } from "./pack-fixture.js";
import type { JsonRpc } from "./read.js";
import { nodeHost, readClassicBalances, scanClassicAccount } from "./read.js";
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

test("a pack that names a huge dust line to relabel large incoming transfers as dust is refused: the verifier uses its own line, and checks the sender list too", async () => {
  const w = chain(3);
  const { st, provenance } = await honest(w, true);
  const pack = packOf(st, provenance);
  const ok = await verifyAuditPack(pack, w.deps);
  assert.equal(by(ok, "rederived"), "holds", JSON.stringify(ok.checks));
  const forged = rebuilt(pack, (p) => {
    for (const a of p.statement.assets) {
      const dust = a.dust as { threshold: string; count: number; total: string };
      dust.threshold = "100000000000000";
      let count = 0;
      let total = 0n;
      for (const l of a.lines) {
        if (BigInt(l.movement.delta) > 0n && l.movement.kind === "transfer") {
          (l as { dust: boolean }).dust = true;
          count += l.movement.folded ?? 1;
          total += BigInt(l.movement.delta);
        }
      }
      dust.count = count;
      dust.total = total.toString();
    }
  });
  const bad = await verifyAuditPack(forged, w.deps);
  assert.equal(by(bad, "rederived"), "failed", JSON.stringify(bad.checks));
  assert.equal(bad.ok, false);
  assert.match(bad.checks.find((c) => c.id === "rederived")?.text ?? "", /dust/);
  // The list of senders the pack names as dust senders is derived too: a name added or dropped fails.
  const named = rebuilt(pack, (p) => {
    const dust = p.statement.assets[0]?.dust as { senders: unknown[] } | undefined;
    assert.ok(dust);
    dust.senders = [
      ...dust.senders,
      { address: Keypair.random().publicKey(), count: 1, total: "1" },
    ];
  });
  assert.equal(by(await verifyAuditPack(named, w.deps), "rederived"), "failed");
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
  // The sentence counts what it linked as what each line is: payouts, and the network fee of the same transactions.
  const linkedLines = annotated.assets.flatMap((a) => a.lines).filter((l) => l.proposal);
  const feeLines = linkedLines.filter((l) => l.movement.kind === "fee").length;
  const payLines = linkedLines.length - feeLines;
  assert.ok(payLines >= 1);
  const said =
    (await verifyAuditPack(right, w.deps)).checks.find((c) => c.id === "links")?.text ?? "";
  assert.match(said, new RegExp(`^${payLines} payouts? `));
  if (feeLines > 0) assert.match(said, new RegExp(` and ${feeLines} network fees? link`));
  else assert.doesNotMatch(said, /fee/);
  assert.doesNotMatch(said, /is that payment/);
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

/** A native payment out of the treasury, as the node still shows it, and the movement it makes. */
function nativePayment(treasury: string, payee: string, ledger: number, amount: bigint, n: number) {
  const addr = (a: string): string => new Address(a).toScVal().toXDR("base64");
  const event: RpcEvent = {
    ledger,
    ledgerClosedAt: "2026-12-19T10:00:00Z",
    contractId: Asset.native().contractId(PASS),
    id: `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${String(n + 1).padStart(10, "0")}`,
    txHash: String(n + 1)
      .repeat(64)
      .slice(0, 64),
    topic: [
      nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"),
      addr(treasury),
      addr(payee),
      nativeToScVal("native", { type: "string" }).toXDR("base64"),
    ],
    value: nativeToScVal(amount, { type: "i128" }).toXDR("base64"),
  };
  return { event, movements: movementsOfEvent(event, treasury, PASS) };
}

function smartPack(opts: {
  creationLedger: number;
  opening: number;
  from: number;
  tx?: string;
  /** A native balance of zero read at this ledger, so the pack has an asset that was proved. */
  proved?: number;
  /** Native payments out of the treasury that the pack lists and the node still shows. */
  pays?: { payee: string; ledger: number; amount: bigint }[];
}) {
  const d = deployment();
  const made = (opts.pays ?? []).map((p, i) => nativePayment(d.id, p.payee, p.ledger, p.amount, i));
  const st = buildStatement({
    network: "testnet",
    treasury: d.id,
    kind: "smart",
    movements: made.flatMap((m) => m.movements),
    opening: {
      ledger: opts.opening,
      balances: {},
      kind: "creation",
      ...(opts.tx === "" ? {} : { creationTx: opts.tx ?? "ab".repeat(32) }),
    },
    coverage: { fromLedger: opts.from, throughLedger: 900, gaps: [] },
    chain:
      opts.proved === undefined
        ? []
        : [{ asset: "native", balance: "0", ledger: opts.proved, source: "test", stableSince: 0 }],
    builtAt: 0,
  });
  const events = replayRpc(
    made.map((m) => m.event),
    { latestLedger: 900, oldestLedger: 100 },
  );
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
  return { pack: packOf(st, []), deps: { ...w.deps, rpc }, treasury: d.id };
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

test("a weight or a label that was edited on both an approver record and its line fails, and so does a record of the wrong kind", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  const weighted = rebuilt(pack, (p) => {
    for (const r of p.provenance)
      for (const a of r.approvers) (a as { weight?: number }).weight = 99;
    for (const a of p.statement.assets) {
      for (const l of a.lines)
        for (const x of l.approvers ?? []) (x as { weight?: number }).weight = 99;
    }
  });
  assert.equal(by(await verifyAuditPack(weighted, w.deps), "approvers"), "failed");
  const labelled = rebuilt(pack, (p) => {
    for (const r of p.provenance)
      for (const a of r.approvers) (a as { label?: string }).label = "the CFO";
    for (const a of p.statement.assets) {
      for (const l of a.lines)
        for (const x of l.approvers ?? []) (x as { label?: string }).label = "the CFO";
    }
  });
  assert.equal(by(await verifyAuditPack(labelled, w.deps), "approvers"), "failed");
  // A record that claims the other kind of treasury is recovered the way this statement's kind says, and differs.
  const kind = rebuilt(pack, (p) => {
    for (const r of p.provenance) (r as { kind: string }).kind = "smart";
  });
  assert.equal(by(await verifyAuditPack(kind, w.deps), "approvers"), "failed");
  assert.equal(by(await verifyAuditPack(pack, w.deps), "approvers"), "holds");
});

test("a movement whose ledger or closing time was changed fails, each named", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  for (const [field, said] of [
    ["closedAt", /closing time is /],
    ["ledger", /ledger is /],
  ] as const) {
    const forged = rebuilt(pack, (p) => {
      const line = p.statement.assets[0]?.lines.find((l) => BigInt(l.movement.delta) < 0n);
      assert.ok(line);
      const moved = line.movement as unknown as Record<string, number>;
      moved[field] = (moved[field] ?? 0) + 1;
    });
    const v = await verifyAuditPack(forged, w.deps);
    assert.equal(by(v, "movements"), "failed", field);
    assert.match(v.checks.find((c) => c.id === "movements")?.text ?? "", said, field);
  }
});

test("an asset described with a scale the asset does not have fails, whatever the pack says", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  assert.equal(by(await verifyAuditPack(pack, w.deps), "asset-meta"), "holds");
  const forged = rebuilt(pack, (p) => {
    (p.statement.assets[0]?.meta as { decimals: number }).decimals = 2;
  });
  const v = await verifyAuditPack(forged, w.deps);
  assert.equal(by(v, "asset-meta"), "failed");
  assert.match(
    v.checks.find((c) => c.id === "asset-meta")?.text ?? "",
    /2 decimals in the pack, 7/,
  );
  // The statement is rebuilt at the scale the network gives, so the lie shows there too.
  assert.equal(v.ok, false);
});

test("a smart pack that compares nothing says it could not check, and reads from its opening whatever coverage it claims", async () => {
  const good = smartPack({ creationLedger: 500, opening: 499, from: 500 });
  const asked: number[] = [];
  const watched: JsonRpc = {
    url: good.deps.rpc.url,
    call: (m, p) => {
      if (m === "getEvents") {
        const start = (p as { startLedger?: number } | undefined)?.startLedger;
        if (start !== undefined) asked.push(start);
      }
      return good.deps.rpc.call(m, p);
    },
  };
  const lying = rebuilt(good.pack, (p) => {
    (p.statement.coverage as { fromLedger: number }).fromLedger = 899;
  });
  const v = await verifyAuditPack(lying, { ...good.deps, rpc: watched });
  assert.ok(asked.length > 0, "the events were read");
  assert.equal(
    Math.min(...asked),
    500,
    "from the ledger after the opening, not from the claimed coverage",
  );
  assert.equal(by(v, "movements"), "cannot-check", JSON.stringify(v.checks));
  assert.equal(
    by(await verifyAuditPack(good.pack, good.deps), "movements"),
    "cannot-check",
    "nothing on either side is not a match",
  );
});

test("a folded row of one transfer is compared like any other row, and a straddling day cannot hide other senders", () => {
  const sender = Keypair.random().publicKey();
  const other = Keypair.random().publicKey();
  const day = 373;
  const at = day * FOLD_LEDGERS + 10_000;
  const row = (
    id: string,
    ledger: number,
    delta: bigint,
    who: string,
    folded?: number,
  ): Movement => ({
    id,
    source: "events",
    ledger,
    closedAt: 0,
    txHash: id,
    asset: "native",
    delta,
    kind: "transfer",
    counterparty: who,
    ...(folded ? { folded } : {}),
  });
  // The straddling row names one sender; another sender's transfers that day on the chain are still compared.
  const packRow = row("fold:a", at + 3, 6003n, sender, 3);
  const seen = [row("c1", at + 1, 1n, other), row("c2", at + 2, 1n, other)];
  const v = checkFolded([packRow], seen, at - 100);
  assert.equal(v.older, 1);
  assert.equal(v.problems.length, 1, "the other sender's two transfers are not set aside");
  // What the chain shows of the straddling sender may not exceed the row.
  const more = [1, 2, 3, 4].map((i) => row(`s${i}`, at + i, 2001n, sender));
  assert.equal(checkFolded([packRow], more, at - 100).problems.length, 1);
  assert.deepEqual(checkFolded([packRow], more.slice(0, 3), at - 100).problems, []);
});

test("a file with a hash that is not a hash, or more records than any pack holds, is refused as not a pack", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  const bad = JSON.parse(JSON.stringify(pack)) as AuditPack;
  (bad.statement.assets[0]?.lines[0]?.movement as { txHash: string }).txHash = "not-a-hash";
  assert.throws(() => parseAuditPack(JSON.stringify(bad)), /not a usable audit pack/);
  const flood = JSON.parse(JSON.stringify(pack)) as AuditPack;
  (flood as unknown as { provenance: unknown[] }).provenance = new Array(10_001).fill(
    provenance[0],
  );
  assert.throws(() => parseAuditPack(JSON.stringify(flood)), /not a usable audit pack/);
  const huge = JSON.parse(JSON.stringify(pack)) as AuditPack;
  (huge.statement.assets[0] as { meta: { decimals: number } }).meta.decimals = 1_000_000_000;
  assert.throws(() => parseAuditPack(JSON.stringify(huge)), /not a usable audit pack/);
});

test("the balance now is not passed when no asset was compared or one could not be read", async () => {
  // No asset in the statement: nothing was compared with the chain's balance.
  const empty = smartPack({ creationLedger: 500, opening: 499, from: 500 });
  assert.equal(by(await verifyAuditPack(empty.pack, empty.deps), "balance-now"), "cannot-check");
  // A token whose balance the node will not give: named as not compared, never counted as a match.
  const token = StrKey.encodeContract(Buffer.alloc(32, 66));
  const base = smartPack({ creationLedger: 500, opening: 499, from: 500 });
  const withToken = rebuilt(base.pack, (p) => {
    const st = p.statement as unknown as {
      assets: unknown[];
    };
    const only = buildStatement({
      network: "testnet",
      treasury: p.statement.treasury,
      kind: "smart",
      movements: [],
      opening: {
        ledger: 499,
        balances: { [`contract:${token}`]: "5" },
        kind: "creation",
        creationTx: "ab".repeat(32),
      },
      coverage: { fromLedger: 500, throughLedger: 900, gaps: [] },
      chain: [],
      builtAt: 0,
    });
    st.assets = only.assets as unknown as unknown[];
  });
  const v = await verifyAuditPack(withToken, base.deps);
  const hit = v.checks.find((c) => c.id === "balance-now");
  assert.equal(hit?.status, "cannot-check", JSON.stringify(v.checks));
});

test("a folded row of one transfer that hides who sent it is compared field by field and fails", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  const hidden = rebuilt(pack, (p) => {
    const line = p.statement.assets[0]?.lines.find(
      (l) => l.movement.kind === "transfer" && BigInt(l.movement.delta) > 0n,
    );
    assert.ok(line, "the account has an incoming transfer");
    const m = line.movement as unknown as Record<string, unknown>;
    m.counterparty = undefined;
    m.folded = 1;
  });
  const v = await verifyAuditPack(hidden, w.deps);
  assert.equal(by(v, "movements"), "failed", JSON.stringify(v.checks));
});

test("a pack with an asset but no movement on either side is not a match for the movements", async () => {
  const proved = smartPack({ creationLedger: 500, opening: 499, from: 500, proved: 900 });
  const v = await verifyAuditPack(proved.pack, proved.deps);
  assert.equal(by(v, "movements"), "cannot-check", JSON.stringify(v.checks));
  const balance = v.checks.find((c) => c.id === "balance-now");
  assert.notEqual(balance?.status, "holds", `nothing was compared: ${balance?.text}`);
});

test("an honest pack still verifies when the chain moves on between reading the movements and reading the balance", async () => {
  const w = chain();
  const { st, provenance } = await honest(w);
  const pack = packOf(st, provenance);
  // Find which read of the tip is the balance read's: the one right before the bare account read.
  const log: string[] = [];
  const watch: typeof w.deps.horizon = {
    url: w.deps.horizon.url,
    get: (path) => {
      log.push(path);
      return w.deps.horizon.get(path);
    },
  };
  await verifyAuditPack(pack, { ...w.deps, horizon: watch });
  const bare = `/accounts/${w.account}`;
  const at = log.findIndex((p, i) => p === bare && log[i - 1] === "/");
  assert.ok(at > 0, "the balance read was found in the log");
  const tipsBefore = log.slice(0, at - 1).filter((p) => p === "/").length;
  // From the balance read on, the chain is one ledger ahead of everything read before it.
  let tips = 0;
  const moving: typeof w.deps.horizon = {
    url: w.deps.horizon.url,
    get: (path) => {
      if (path === "/") {
        const ledger = tips++ < tipsBefore ? w.rec.tip.latest : w.rec.tip.latest + 1;
        return Promise.resolve({
          history_latest_ledger: ledger,
          history_elder_ledger: w.rec.tip.elder,
        } as never);
      }
      return w.deps.horizon.get(path);
    },
  };
  const v = await verifyAuditPack(pack, { ...w.deps, horizon: moving });
  assert.equal(by(v, "balance-now"), "holds", JSON.stringify(v.checks));
  assert.equal(v.ok, true, JSON.stringify(v.checks));
});

test("a smart pack with real movement lines holds, and with its per-asset chain proof stripped a changed payee still fails", async () => {
  const payee = Keypair.random().publicKey();
  const elsewhere = Keypair.random().publicKey();
  const w = smartPack({
    creationLedger: 500,
    opening: 499,
    from: 500,
    pays: [{ payee, ledger: 700, amount: 250_000_000n }],
  });
  const lines = w.pack.statement.assets.flatMap((a) => a.lines);
  assert.equal(lines.length, 1, "the pack holds the one payment line");
  assert.equal(
    w.pack.statement.assets.every((a) => a.proof.chain === undefined),
    true,
    "this pack carries no per-asset chain proof",
  );
  const honestRun = await verifyAuditPack(w.pack, w.deps);
  assert.equal(by(honestRun, "movements"), "holds", JSON.stringify(honestRun.checks));
  const changed = rebuilt(w.pack, (p) => {
    const m = p.statement.assets[0]?.lines[0]?.movement as { counterparty?: string };
    m.counterparty = elsewhere;
  });
  const v = await verifyAuditPack(changed, w.deps);
  assert.equal(by(v, "movements"), "failed", JSON.stringify(v.checks));
  assert.equal(v.ok, false);
  assert.match(v.checks.find((c) => c.id === "movements")?.text ?? "", new RegExp(payee));
  // A line the node cannot show at all, in a ledger it still holds, is a failure and not a skipped check.
  const invented = rebuilt(w.pack, (p) => {
    const m = p.statement.assets[0]?.lines[0]?.movement as { id: string; txHash: string };
    m.id = `${m.id.slice(0, -3)}999`;
    m.txHash = "f".repeat(64);
  });
  assert.equal(by(await verifyAuditPack(invented, w.deps), "movements"), "failed");
});

test("a classic payment to a muxed address keeps the id, one per payment", async () => {
  const w = chain();
  // The two payments of the account went to ids 7 and 9 of the same payee account.
  const ops = Object.values(w.rec.operations ?? {}).filter((o) => o.to !== undefined);
  assert.equal(ops.length, 2);
  (ops[0] as { to_muxed_id?: string }).to_muxed_id = "7";
  (ops[1] as { to_muxed_id?: string }).to_muxed_id = "9";
  const scan = await scanClassicAccount(w.deps.horizon, w.account);
  const out = scan.movements.filter((m) => m.delta < 0n && m.kind === "transfer");
  assert.deepEqual(
    out.map((m) => [m.counterparty, m.muxedId]),
    [
      [w.other, "7"],
      [w.other, "9"],
    ],
  );
  // What came in keeps no id.
  assert.equal(
    scan.movements.filter((m) => m.delta > 0n).every((m) => m.muxedId === undefined),
    true,
  );
});

test("a statement names the node it read by its host only, never a path or a key", async () => {
  assert.equal(
    nodeHost("https://user:pw@node.example.org:8443/rpc/KEY123?apikey=KEY456#x"),
    "node.example.org:8443",
  );
  assert.equal(nodeHost("not a url"), "the node");
  const w = chain();
  const keyed = {
    url: "https://horizon.example.org/v2/SECRETKEY?token=SECRETTOKEN",
    get: (path: string) => w.deps.horizon.get(path),
  } as typeof w.deps.horizon;
  const read = await readClassicBalances(keyed, w.account);
  const sources = read.balances.map((b) => b.source);
  assert.ok(sources.length > 0);
  for (const s of sources) assert.equal(s, "horizon.example.org");
  assert.doesNotMatch(JSON.stringify(read), /SECRET/);
});

test("the classic reference pack says what its links are: three payouts (two of them fund new accounts) and the three network fees of the same transactions, not six payouts", async () => {
  const text = readFileSync(
    new URL("../../../web/public/reference/audit-pack-classic.json", import.meta.url),
    "utf8",
  );
  const pack = parseAuditPack(text);
  assert.ok("statement" in pack, "the reference pack parses");
  const offline = {
    get: async () => {
      throw new Error("offline");
    },
  };
  const checks: { id: string; status: string; text: string }[] = [];
  await checkLinks(
    pack as AuditPack,
    { horizon: offline as never, passphrase: PASS, verifiers: {} as never },
    (id, status, text) => checks.push({ id, status, text }),
  );
  const links = checks.find((c) => c.id === "links");
  assert.equal(links?.status, "holds", JSON.stringify(checks));
  assert.equal(
    links?.text,
    "3 payouts and 3 network fees link to a proposal in the pack whose executed transaction is the one that made them.",
  );
});
