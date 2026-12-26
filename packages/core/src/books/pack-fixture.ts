import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { type AuditPack, annotateStatement, buildAuditPack } from "./audit.js";
import type { HorizonEffect, HorizonTransaction } from "./effects.js";
import { collectProvenance } from "./enrich.js";
import { foldToFit } from "./fold.js";
import { readClassicBalances, scanClassicAccount } from "./read.js";
import { type ChainRecording, replayHorizon } from "./replay.js";
import { buildStatement, type Statement } from "./statement.js";

// Test world for the audit pack: a recorded classic account (replayed Horizon, no network), an
// honest pack of it and a copy with one payee changed and the digest recomputed. The unit tests of
// the core, the command line and the app all verify the same pair.

export const PASS = Networks.TESTNET;
export const NOBODY = { ed25519: [], webauthn: [] };

/**
 * A classic account made at ledger 1000 with 100 XLM, which received 50 from someone at 1010, paid
 * 50 away at 1020 and 7 at 1030. Its payments carry real envelopes signed by its own key, so the
 * approvers can be recovered the way they are on the real chain.
 */
export function chain(dust = 0) {
  const key = Keypair.random();
  const account = key.publicKey();
  const other = Keypair.random().publicKey();
  const funder = Keypair.random().publicKey();
  const effects: HorizonEffect[] = [];
  const transactions: HorizonTransaction[] = [];
  // The operations Horizon names by id, so the other side of a transfer is known (the same way a
  // real read finds who was paid).
  const operations: Record<string, { transaction_hash: string; from?: string; to?: string }> = {};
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
    const txHash = hashHex ?? String(ledger).padStart(64, "0");
    if (effect.type === "account_credited") {
      operations[(t + 1n).toString()] = { transaction_hash: txHash, from: feeAccount };
    } else if (effect.type === "account_debited") {
      operations[(t + 1n).toString()] = { transaction_hash: txHash, to: other };
    }
    transactions.push({
      hash: txHash,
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
      toHex(tx.hash()),
    );
  };
  add(1000, funder, { type: "account_created", starting_balance: "100.0000000" });
  add(1010, other, { type: "account_credited", amount: "50.0000000", asset_type: "native" });
  for (let i = 0; i < dust; i++) {
    add(1011 + i, other, { type: "account_credited", amount: "0.0000001", asset_type: "native" });
  }
  pay(1020, "50.0000000", "1");
  pay(1030, "7.0000000", "2");
  // 100 + 50 - 50 - 7 - two fees of 100 stroops
  const rec: ChainRecording = {
    tip: { latest: 2000, elder: 1 },
    accounts: {
      [account]: {
        effects,
        transactions,
        balances: [{ asset_type: "native", balance: `92.99998${String(dust).padStart(2, "0")}` }],
        last_modified_ledger: 1030,
        events: [],
      },
    },
    operations,
  };
  return {
    account,
    other,
    rec,
    deps: { horizon: replayHorizon(rec), passphrase: PASS, verifiers: NOBODY },
  };
}

export type World = ReturnType<typeof chain>;

export async function honest(w: World, fold = false) {
  const h = w.deps.horizon;
  const scan = await scanClassicAccount(h, w.account);
  const movements = fold
    ? foldToFit(scan.movements, { room: 100, noiseRoom: 100 }).movements
    : scan.movements;
  const bal = await readClassicBalances(h, w.account);
  const st = buildStatement({
    network: "testnet",
    treasury: w.account,
    kind: "classic",
    movements,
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

export const packOf = (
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
export const by = (v: { checks: readonly { id: string; status: string }[] }, id: string) =>
  v.checks.find((c) => c.id === id)?.status;
export const rebuilt = (pack: AuditPack, edit: (p: AuditPack) => void): AuditPack => {
  const copy = JSON.parse(JSON.stringify(pack)) as AuditPack;
  edit(copy);
  return buildAuditPack({
    statement: copy.statement,
    provenance: copy.provenance,
    proposals: copy.proposals,
    createdAt: copy.createdAt,
  });
};

/** An honest pack of the recorded account and a copy with the payee of one payment changed, digest recomputed. */
export async function tamperedPackPair(dust = 0): Promise<{
  readonly world: World;
  readonly honest: AuditPack;
  readonly tampered: AuditPack;
  readonly stranger: string;
}> {
  const world = chain(dust);
  const got = await honest(world, dust > 0);
  const pack = packOf(got.st, got.provenance);
  const stranger = Keypair.random().publicKey();
  const tampered = rebuilt(pack, (p) => {
    for (const a of p.statement.assets) {
      for (const l of a.lines) {
        if (BigInt(l.movement.delta) < 0n && l.movement.kind === "transfer") {
          (l.movement as { counterparty: string }).counterparty = stranger;
        }
      }
    }
  });
  return { world, honest: pack, tampered, stranger };
}

/**
 * A `fetch` that answers Horizon's address (and an RPC's network question) from a replayed recording, so a front end that reads the
 * network the ordinary way can be tested against the recorded account with no network at all.
 */
export function horizonFetch(world: World): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (init?.method === "POST") {
      // A Soroban RPC asked which network it serves; a classic account needs nothing else from it.
      const call = JSON.parse(String(init.body ?? "{}")) as { id?: number; method?: string };
      const answer =
        call.method === "getNetwork"
          ? { result: { passphrase: PASS } }
          : { error: { code: -32601, message: `${call.method} is not served by this fixture` } };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id ?? 1, ...answer }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    try {
      const body = await world.deps.horizon.get(`${url.pathname}${url.search}`);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } catch (e) {
      if (e instanceof Error && e.name === "NotFound") return new Response("{}", { status: 404 });
      throw e;
    }
  }) as typeof fetch;
}
