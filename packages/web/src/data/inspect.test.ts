import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { type ChainRecording, MAINNET, replayHorizon } from "@motion-carried/core";
import { loadFixture } from "@motion-carried/core/fixtures";
import { Config, Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  addressFromHash,
  INSPECT_BOOKS_SECONDS,
  inspectEnv,
  inspectTarget,
  loadInspectAccount,
  loadInspectAuthority,
  loadInspectBooks,
  loadInspectCheck,
  MISSING_SENTENCE,
  NO_CREATION_SENTENCE,
  SMART_SENTENCE,
} from "./inspect.js";

/**
 * The stand-in is a real HTTP server on 127.0.0.1 that answers the few Horizon paths the page reads:
 * the accounts it is given, and the books paths from a recorded chain. It is a stand-in for the
 * public Horizon and is listed with the mocks in the README.
 */
const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
);
const idOf = (label: string): string => {
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === label);
  if (!hit) throw new Error(`no ${label}`);
  return hit[0];
};

interface Shape {
  readonly signers: readonly { key: string; weight: number }[];
  readonly thresholds: readonly [number, number, number];
  readonly immutable?: boolean;
  readonly homeDomain?: string;
}

const accountJson = (id: string, shape: Shape, balances: unknown, ledger: number) => ({
  id,
  account_id: id,
  sequence: "1",
  subentry_count: 0,
  last_modified_ledger: ledger,
  thresholds: {
    low_threshold: shape.thresholds[0],
    med_threshold: shape.thresholds[1],
    high_threshold: shape.thresholds[2],
  },
  flags: {
    auth_required: false,
    auth_revocable: false,
    auth_immutable: shape.immutable === true,
    auth_clawback_enabled: false,
  },
  ...(shape.homeDomain ? { home_domain: shape.homeDomain } : {}),
  balances,
  signers: shape.signers.map((s) => ({ ...s, type: "ed25519_public_key" })),
  data: {},
  num_sponsoring: 0,
  num_sponsored: 0,
  paging_token: id,
});

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

interface Stand {
  readonly url: string;
  /** The paths it was asked, in order. */
  readonly asked: string[];
}

async function standIn(
  shapes: Record<string, Shape>,
  recording: ChainRecording = rec,
  /** Accounts that exist with nothing to read (a signer's own account). */
  plain: readonly string[] = [],
): Promise<Stand> {
  const replay = replayHorizon(recording);
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    asked.push(path);
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const m = /^\/accounts\/([^/?]+)$/.exec(path);
    const id = m?.[1];
    if (id && shapes[id]) {
      const acct = recording.accounts[id];
      return send(
        200,
        accountJson(id, shapes[id], acct?.balances ?? [], acct?.last_modified_ledger ?? 1),
      );
    }
    if (id && plain.includes(id)) {
      return send(
        200,
        accountJson(id, { signers: [{ key: id, weight: 1 }], thresholds: [0, 0, 0] }, [], 1),
      );
    }
    if (id) return send(404, { status: 404, title: "Resource Missing" });
    replay.get(path).then(
      (body) => send(200, body),
      () => send(404, { status: 404, title: "Resource Missing" }),
    );
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

Config.setAllowHttp(true);
const still = { signal: new AbortController().signal, report: () => undefined };
const SIGNER_1 = Keypair.random().publicKey();
const SIGNER_2 = Keypair.random().publicKey();

test("the page reads the main network's Horizon unless a test names another", () => {
  const env = inspectEnv();
  assert.equal(env.network.name, "mainnet");
  assert.equal(env.network.passphrase, MAINNET.passphrase);
  assert.equal(env.network.horizonUrl, "https://horizon.stellar.org");
  assert.equal(env.readers.rpc, undefined, "no Soroban RPC handle exists");
  assert.ok(INSPECT_BOOKS_SECONDS <= 60);
});

test("the address is read from the part of the link after the #", () => {
  const g = Keypair.random().publicKey();
  assert.equal(addressFromHash(`#${g}`), g);
  assert.equal(addressFromHash(g), g);
  assert.equal(addressFromHash(""), "");
  assert.equal(addressFromHash(`#${encodeURIComponent(` ${g} `)}`), ` ${g} `);
  assert.equal(
    addressFromHash("#%E0%A4%A"),
    "%E0%A4%A",
    "a bad escape is kept, and then fails as an address",
  );
});

test("an address is a classic account, a smart account or one sentence that says why not", () => {
  const g = Keypair.random().publicKey();
  const c = StrKey.encodeContract(Buffer.alloc(32, 7));
  assert.deepEqual(inspectTarget(`  ${g}\n`), { kind: "classic", address: g });
  assert.deepEqual(inspectTarget(c), { kind: "smart", address: c });
  for (const bad of ["", "hello", `${g}x`, g.slice(0, 40), "G\u0000".padEnd(56, "A")]) {
    const t = inspectTarget(bad);
    assert.equal(t.kind, "invalid", bad);
    assert.ok(t.kind === "invalid" && !t.sentence.includes("\n"));
  }
  const muxed = StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 3));
  const named = inspectTarget(muxed);
  assert.ok(named.kind === "invalid" && /muxed/.test(named.sentence));
});

test("a 2 of 3 account: the map names the groups, the check reads it, the books are proved", async () => {
  const id = idOf("B");
  const stand = await standIn(
    {
      [id]: {
        signers: [
          { key: id, weight: 0 },
          { key: SIGNER_1, weight: 1 },
          { key: SIGNER_2, weight: 1 },
          { key: idOf("A"), weight: 1 },
        ],
        thresholds: [2, 2, 2],
      },
    },
    rec,
    [SIGNER_1, SIGNER_2],
  );
  const env = inspectEnv(stand.url, () => 1000);

  assert.equal((await loadInspectAccount(env, id)).exists, true);

  const map = await loadInspectAuthority(env, id);
  assert.match(map, /Authority map of the classic account G/);
  assert.match(map, /Network mainnet/);
  assert.match(map, /Signers \(4\)/);
  assert.match(map, /What this account.s signers can do/);
  assert.match(map, /Possible: yes/);
  assert.doesNotMatch(map, /treasury|your team/i);
  assert.match(map, /Loss alone stops something: no key/);

  const check = await loadInspectCheck(env, id);
  assert.match(check.text, new RegExp(`^Account ${id}\\n`));
  assert.match(check.text, /Findings:/);
  assert.equal(check.critical + check.warnings + check.notes > 0, true);

  const books = await loadInspectBooks(env, id, still);
  assert.equal(books.proven, true, books.statement);
  assert.match(books.headline, /^Proved/);
  assert.deepEqual(books.why, []);
  assert.ok(
    books.proofs.every((p) => /holds|issuer/.test(p)),
    books.proofs.join(),
  );
  assert.match(books.source, /^the chain directly/);
  assert.ok(books.statement.includes("Books for"));

  // Only reads of Horizon's accounts, operations and root were asked.
  assert.ok(stand.asked.length > 0);
  assert.ok(
    stand.asked.every((p) => /^\/($|accounts\/|operations\/)/.test(p)),
    stand.asked.join(),
  );
});

test("a locked account says that no one can sign, and the check says why it is permanent", async () => {
  const id = idOf("PAYER");
  const stand = await standIn({
    [id]: {
      signers: [{ key: id, weight: 0 }],
      thresholds: [1, 1, 1],
      immutable: true,
      homeDomain: "issuer.example",
    },
  });
  const env = inspectEnv(stand.url, () => 1000);
  const map = await loadInspectAuthority(env, id);
  assert.match(map, /\(cannot approve\)/);
  assert.match(map, /Possible: no\. No rule that covers it can authorize anything now\./);
  assert.match(map, /Can do something alone: no key/);
  const check = await loadInspectCheck(env, id);
  assert.match(check.text, /^Account /);
  assert.match(check.text, /no transaction can ever be authorized/);
  assert.match(check.text, /flags locked \(immutable\)/);
  assert.match(check.text, /Home domain: issuer\.example/);
  assert.ok(check.warnings >= 1);
});

test("books whose history does not begin with the creation are not proved, and say why", async () => {
  const id = idOf("B");
  const cut: ChainRecording = {
    ...rec,
    accounts: {
      ...rec.accounts,
      [id]: {
        ...(rec.accounts[id] as ChainRecording["accounts"][string]),
        effects: (rec.accounts[id] as ChainRecording["accounts"][string]).effects.slice(2),
      },
    },
  };
  const stand = await standIn(
    { [id]: { signers: [{ key: id, weight: 1 }], thresholds: [0, 0, 0] } },
    cut,
  );
  const books = await loadInspectBooks(
    inspectEnv(stand.url, () => 1000),
    id,
    still,
  );
  assert.equal(books.proven, false);
  assert.match(books.headline, /^The books cannot be proved because the history is incomplete/);
  assert.ok(books.why.includes(NO_CREATION_SENTENCE));
  assert.ok(!/^Proved/.test(books.headline));
  // Never a mismatch for books with no known opening, never an opening of 0, never a pool named.
  assert.doesNotMatch(books.statement, /MISMATCH|mismatch/);
  assert.doesNotMatch(books.statement, /opening 0\b/);
  assert.match(books.statement, /opening unknown/);
  assert.doesNotMatch(books.statement, /\bpool\b/i);
});

test("an account that does not exist is said so, and nothing else is read", async () => {
  const stand = await standIn({});
  const env = inspectEnv(stand.url, () => 1000);
  const id = Keypair.random().publicKey();
  const found = await loadInspectAccount(env, id);
  assert.deepEqual(found, { exists: false, text: MISSING_SENTENCE });
  assert.equal(await loadInspectAuthority(env, id), MISSING_SENTENCE);
  assert.match(MISSING_SENTENCE, /does not exist on the main network/);
});

test("a smart account is not read at all, and its policies are said to be unknown", () => {
  const c = StrKey.encodeContract(Buffer.alloc(32, 9));
  assert.equal(inspectTarget(c).kind, "smart");
  assert.match(SMART_SENTENCE, /Soroban RPC, which this page does not call/);
  assert.match(SMART_SENTENCE, /policies are unknown here/);
  assert.match(SMART_SENTENCE, /does not guess/);
});

test("an invalid address is one sentence", () => {
  const t = inspectTarget("not an address");
  assert.equal(t.kind, "invalid");
  assert.match(t.kind === "invalid" ? t.sentence : "", /not an account address/);
});
