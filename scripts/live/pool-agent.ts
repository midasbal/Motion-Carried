import { readFileSync, writeFileSync } from "node:fs";
import {
  TESTNET_CONTRACTS as C,
  classicPaymentOperations,
  createClassicProposal,
  createHorizon,
  createRpc,
  createSmartPayout,
  draftOf,
  ed25519Signer,
  executeNextClassicChunk,
  executeSmartProposal,
  exportBundle,
  importBundle,
  inspectProposal,
  loadClassicAccount,
  nextChunk,
  PoolClient,
  PoolError,
  PoolTampered,
  type Proposal,
  type ProposalView,
  readClassicState,
  readSmartState,
  type SmartProposal,
  signClassic,
  signEd25519,
  signerId,
  signProposer,
  TESTNET,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";

/**
 * One party in the pool flow, as its own process. It knows the pool's address, the proposal id
 * and its own key (from the environment, never printed), and nothing else: everything it learns
 * about a proposal comes through the pool's HTTP API and is verified here. It prints one
 * `RESULT {json}` line.
 */
const network = TESTNET;
const server = createRpc(network);
const horizon = createHorizon(network);
const units = { [C.nativeAsset]: { symbol: "XLM", decimals: 7 } };
const now = (): number => Math.floor(Date.now() / 1000);

const key = (name: string): Keypair => {
  const secret = process.env[name];
  if (!secret) throw new Error(`${name} is not set`);
  return Keypair.fromSecret(secret);
};

const decodeLines = (v: ProposalView): string[] =>
  v.chunks.map((c) => `chunk ${c.index + 1}: ${c.decode.lines.map((l) => l.text).join(" ")}`);

async function stateOf(p: Proposal) {
  return p.kind === "smart"
    ? readSmartState(server, network, p.treasury, TESTNET_READ_SOURCE, TESTNET_POLICIES, { units })
    : readClassicState(horizon, p.treasury);
}

type Args = Record<string, unknown>;
const commands: Record<string, (a: Args) => Promise<unknown>> = {
  async propose(a) {
    const client = new PoolClient({ baseUrl: a.pool as string });
    const kp = key("AGENT_SECRET");
    const payees = a.payees as { to: string; amount: string }[];
    let p: Proposal;
    if (a.kind === "smart") {
      p = await createSmartPayout(server, network, {
        account: a.treasury as string,
        creator: kp.publicKey(),
        sourceAccount: TESTNET_READ_SOURCE,
        token: C.nativeAsset,
        lines: payees.map((x) => ({ to: x.to, amount: BigInt(x.amount) })),
        payoutRuleId: a.payoutRule as number,
        now: now(),
        directory: TESTNET_POLICIES,
        units,
        label: a.label as string,
      });
    } else {
      const acct = await loadClassicAccount(horizon, a.treasury as string);
      p = createClassicProposal({
        account: a.treasury as string,
        creator: kp.publicKey(),
        accountSequence: acct.sequence,
        groups: payees.map((x) => classicPaymentOperations([{ to: x.to, amount: x.amount }])),
        networkPassphrase: network.passphrase,
        network: "testnet",
        now: now(),
        label: a.label as string,
      });
    }
    const view = await client.create(draftOf(p), signProposer(p, kp));
    return { id: view.proposal.id, chunkCount: p.chunks.length, status: view.proposal.status };
  },

  async inspect(a) {
    const client = new PoolClient({ baseUrl: a.pool as string });
    const view = await client.fetch(a.id as string);
    const p = view.proposal;
    const v = inspectProposal(p, await stateOf(p), units);
    return {
      id: p.id,
      status: p.status,
      ready: v.revalidation?.ready,
      approvers: v.signers.length,
      lines: decodeLines(v),
      chunks: p.chunks.map((c) => ({ state: c.state, txHash: c.txHash, ledger: c.ledger })),
    };
  },

  async approve(a) {
    const client = new PoolClient({ baseUrl: a.pool as string });
    const kp = key("AGENT_SECRET");
    const view = await client.fetch(a.id as string);
    const p = view.proposal;
    // What this signer sees and signs is rebuilt here from the signables, not taken from the pool.
    const shown = inspectProposal(p, await stateOf(p), units);
    const approvals = p.chunks.map((c) => {
      if (p.kind === "smart") {
        const approval = signEd25519(c.signable as SmartProposal, kp, C.ed25519Verifier);
        const data = { scheme: "smart" as const, approval };
        return a.forge
          ? {
              ...data,
              approval: {
                ...approval,
                signature: `${approval.signature.startsWith("0") ? "1" : "0"}${approval.signature.slice(1)}`,
              },
            }
          : data;
      }
      return {
        scheme: "classic" as const,
        signature: signClassic(c.signable as Parameters<typeof signClassic>[0], kp),
      };
    });
    const signer =
      p.kind === "smart"
        ? signerId(ed25519Signer(C.ed25519Verifier, kp.rawPublicKey()))
        : kp.publicKey();
    const after = await client.postApprovals(p.id, { signer, approvals });
    return { signer, status: after.proposal.status, lines: decodeLines(shown) };
  },

  async execute(a) {
    const client = new PoolClient({
      baseUrl: a.pool as string,
      chain: { network, readers: { rpc: server, horizon } },
    });
    const id = a.id as string;
    let p = (await client.fetch(id)).proposal;
    const sent = new Set<string>();
    const recorded: string[] = [];
    const recordErrors: string[] = [];
    let queue: Promise<void> = Promise.resolve();
    const note = (q: Proposal): void => {
      for (const c of q.chunks) {
        const tx = c.txHash;
        // Only a chunk this executor has itself seen succeed is worth a hint; the pool checks the chain anyway.
        if (!tx || c.state !== "executed") continue;
        const k = `${c.index}:${c.state}`;
        if (sent.has(k)) continue;
        sent.add(k);
        queue = queue.then(async () => {
          try {
            let r = await client.recordExecution(id, c.index, tx);
            // The pool's own chain read can lag behind ours by a moment: ask again a few times.
            for (let again = 0; again < 4 && r.state === "pending"; again++) {
              await new Promise((res) => setTimeout(res, 3000));
              r = await client.recordExecution(id, c.index, tx);
            }
            recorded.push(`chunk ${c.index + 1} ${c.state}: pool says ${r.state}`);
          } catch (e) {
            recordErrors.push(
              `chunk ${c.index + 1} ${c.state}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        });
      }
    };
    if (p.kind === "smart") {
      p = await executeSmartProposal(
        p,
        { server, network, directory: TESTNET_POLICIES, payer: key("PAYER_SECRET"), units },
        { onUpdate: note },
      );
    } else {
      while (nextChunk(p)) {
        p = await executeNextClassicChunk(
          p,
          { horizon, network },
          {
            onUpdate: (q) => {
              p = q;
              note(q);
            },
          },
        );
      }
    }
    await queue;
    const final = (await client.fetch(id)).proposal;
    return {
      local: p.status,
      status: final.status,
      recorded,
      recordErrors,
      chunks: final.chunks.map((c) => ({ state: c.state, txHash: c.txHash, ledger: c.ledger })),
    };
  },

  async export(a) {
    const client = new PoolClient({ baseUrl: a.pool as string });
    const text = exportBundle(await client.fetch(a.id as string), now());
    writeFileSync(a.out as string, text);
    return { bytes: text.length };
  },

  async import(a) {
    const client = new PoolClient({ baseUrl: a.pool as string });
    const r = await importBundle(client, readFileSync(a.file as string, "utf8"));
    return {
      id: r.view.proposal.id,
      status: r.view.proposal.status,
      approvers: new Set(r.view.proposal.approvals.map((x) => x.signer)).size,
      skipped: r.skipped,
    };
  },
};

const [cmd, raw] = process.argv.slice(2);
const run = commands[cmd ?? ""];
try {
  if (!run) throw new Error(`Unknown command ${String(cmd)}`);
  const result = await run(JSON.parse(raw ?? "{}") as Args);
  console.log(`RESULT ${JSON.stringify(result)}`);
} catch (e) {
  const code = e instanceof PoolError ? e.code : e instanceof PoolTampered ? "tampered" : "error";
  console.log(
    `RESULT ${JSON.stringify({ error: { code, message: e instanceof Error ? e.message : String(e) } })}`,
  );
}
