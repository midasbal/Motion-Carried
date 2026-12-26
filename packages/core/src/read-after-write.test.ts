import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, test } from "node:test";
import {
  Account,
  Asset,
  Horizon,
  Keypair,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { retryingReads } from "./network.js";
import { holdHorizonReads, loadAccountOnceCreated, NodeBehind } from "./read-after-write.js";

/** A node on this machine that answers each method with the answers given, one per ask. */
interface Node {
  readonly url: string;
  readonly asked: string[];
}

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function standIn(
  answer: (path: string, method: string, ask: number) => object,
): Promise<Node> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const call = body.startsWith("{")
        ? (JSON.parse(body) as { id: number; method: string })
        : null;
      const path = (req.url ?? "").split("?")[0] as string;
      const what = call?.method ?? `${req.method} ${path}`;
      asked.push(what);
      const result = answer(path, what, asked.filter((a) => a === what).length);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(call ? { jsonrpc: "2.0", id: call.id, result } : result));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, asked };
}

const source = Keypair.random();
const tx = new TransactionBuilder(new Account(source.publicKey(), "7"), {
  fee: "100",
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(
    Operation.payment({
      destination: Keypair.random().publicKey(),
      asset: Asset.native(),
      amount: "1",
    }),
  )
  .setTimeout(30)
  .build();

const landed = { status: "SUCCESS", ledger: 100, latestLedger: 100 };
const quick = { pause: async () => {} };
const handle = (url: string): rpc.Server =>
  retryingReads(new rpc.Server(url, { allowHttp: true }), 1, quick);
const accountKey = xdr.LedgerKey.account(
  new xdr.LedgerKeyAccount({ accountId: source.xdrPublicKey() }),
);
const accountEntry = {
  key: accountKey.toXDR("base64"),
  xdr: xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: source.xdrPublicKey(),
      balance: 1_000_000n,
      seqNum: 8n,
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: new Uint8Array([1, 0, 0, 0]),
      signers: [],
      ext: xdr.AccountEntryExt.fromXDR(Buffer.alloc(4)),
    }),
  ).toXDR("base64"),
  lastModifiedLedgerSeq: 100,
};
/** The getTransaction result carries no XDR: the SDK parses it only for a transaction it was given. */
const bare = (found: typeof landed): object => ({
  ...found,
  envelopeXdr: tx.toEnvelope().toXDR("base64"),
  resultXdr: "AAAAAAAAAGQAAAAAAAAAAAAAAAA=",
  // An empty version 3 record: the union's number, then five empty fields.
  resultMetaXdr: Buffer.from([0, 0, 0, 3, ...new Array(20).fill(0)]).toString("base64"),
});

test("after a transaction lands, an answer from before its ledger is asked again: entries, an account, the latest ledger", async () => {
  const node = await standIn((_, method, ask) => {
    if (method === "getTransaction") return bare(landed);
    if (method === "getLatestLedger")
      return { id: "a", sequence: ask < 3 ? 99 : 101, protocolVersion: 23 };
    // Behind for two asks: the account is not there yet.
    const behind = ask % 3 !== 0;
    return { latestLedger: behind ? 99 : 100, entries: behind ? [] : [accountEntry] };
  });
  const server = handle(node.url);
  await server.getTransaction("ab".repeat(32));
  assert.equal((await server.getAccount(source.publicKey())).sequenceNumber(), "8");
  assert.equal((await server.getLedgerEntries(accountKey)).entries.length, 1);
  // The raw form: the parsed one wants a whole ledger header, which says nothing more here.
  const dated = server as unknown as { _getLatestLedger(): Promise<{ sequence: number }> };
  assert.equal((await dated._getLatestLedger()).sequence, 101);
  assert.equal(node.asked.filter((a) => a === "getLedgerEntries").length, 6);
  assert.ok(!node.asked.includes("sendTransaction"), "a read never sends");
});

test("a simulation from before the landed ledger is run again", async () => {
  const node = await standIn((_, method, ask) =>
    method === "getTransaction"
      ? bare(landed)
      : { latestLedger: ask < 2 ? 99 : 100, error: ask < 2 ? "rule not found" : "another answer" },
  );
  const server = handle(node.url);
  await server.getTransaction("ab".repeat(32));
  const sim = await server.simulateTransaction(tx);
  assert.equal("error" in sim && sim.error, "another answer");
});

test("a node that never catches up is reported in one sentence, also for an account read", async () => {
  const node = await standIn((_, method) =>
    method === "getTransaction" ? bare(landed) : { latestLedger: 99, entries: [] },
  );
  const server = handle(node.url);
  await server.getTransaction("ab".repeat(32));
  for (const read of [
    () => server.getLedgerEntries(accountKey),
    () => server.getAccount(source.publicKey()),
  ]) {
    await assert.rejects(read(), (e: unknown) => {
      assert.ok(e instanceof NodeBehind, String(e));
      assert.match(e.message, /answered from ledger 99, before ledger 100 .* asked 10 times/);
      assert.match(e.message, /nothing was sent again/);
      return true;
    });
  }
  assert.equal(node.asked.filter((a) => a === "getLedgerEntries").length, 20);
});

test("with no transaction seen, an answer is taken as it comes", async () => {
  const node = await standIn(() => ({ latestLedger: 3, entries: [] }));
  await handle(node.url).getLedgerEntries(accountKey);
  assert.equal(node.asked.length, 1);
});

test("a classic account is read again until it shows the transaction just submitted for it", async () => {
  const node = await standIn((path, what, ask) => {
    if (what.startsWith("POST")) return { hash: "cd".repeat(32), ledger: 200, successful: true };
    // The memo check of a submit reads the destination; only the source's account is counted.
    const other = path.split("/").pop() as string;
    if (other !== source.publicKey())
      return { id: other, account_id: other, sequence: "1", data_attr: {} };
    const id = source.publicKey();
    return { id, account_id: id, sequence: "8", last_modified_ledger: ask < 3 ? 150 : 200 };
  });
  const horizon = holdHorizonReads(new Horizon.Server(node.url, { allowHttp: true }), quick);
  await horizon.submitTransaction(tx);
  assert.equal((await horizon.loadAccount(source.publicKey())).last_modified_ledger, 200);
  assert.equal(node.asked.filter((a) => a.startsWith("POST")).length, 1);
});

test("an account the faucet just made is waited for until the node shows it, and one that never shows is a sentence", async () => {
  let asks = 0;
  const notFound = () => Object.assign(new Error("Not Found"), { response: { status: 404 } });
  const lagging = {
    loadAccount: async () => {
      asks++;
      if (asks < 4) throw notFound();
      return { id: "ok" } as never;
    },
  };
  const instant = { pausesMs: [1, 1, 1, 1], pause: async () => undefined };
  assert.deepEqual(await loadAccountOnceCreated(lagging, "GABC", instant), { id: "ok" });
  assert.equal(asks, 4);
  const never = {
    loadAccount: async () => {
      throw notFound();
    },
  };
  await assert.rejects(
    loadAccountOnceCreated(never, "GABC", instant),
    /does not show the account GABC yet.*Nothing was sent/,
  );
  const broken = {
    loadAccount: async () => {
      throw Object.assign(new Error("Bad Request"), { response: { status: 400 } });
    },
  };
  await assert.rejects(loadAccountOnceCreated(broken, "GABC", instant), /Bad Request/);
});
