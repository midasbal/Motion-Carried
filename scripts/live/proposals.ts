import {
  type ApprovalData,
  addApprovalSession,
  applyRevalidation,
  beginChunk,
  TESTNET_CONTRACTS as C,
  ChunkNotRunnable,
  createSmartProposal,
  deploySmartAccount,
  ed25519Signer,
  executeNextSmartChunk,
  executeSmartProposal,
  inspectProposal,
  nextChunk,
  openProposal,
  type PayoutLine,
  type Proposal,
  readSmartState,
  revalidateProposal,
  type SmartCall,
  type SmartProposal,
  setupSafeTreasury,
  signEd25519,
  signerId,
  signerScVal,
  TESTNET_POLICIES,
  thresholdParams,
  transferCall,
  u32,
  verifyProposal,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import {
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  refusal,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * One proposal model, end to end on testnet: a two chunk payout approved in one session per
 * signer; a governance removal and re-addition of a signer showing that an approval stops
 * counting and counts again (flagged as revived); partial completion that resumes; and the
 * spending limit checked at creation and again before execution.
 */
const now = (): number => Math.floor(Date.now() / 1000);
const funder = await funded("medium");
const payee = await funded();
const source = funder.publicKey();
const units = { [C.nativeAsset]: { symbol: "XLM", decimals: 7 } };
const [a, b, c] = [Keypair.random(), Keypair.random(), Keypair.random()] as [
  Keypair,
  Keypair,
  Keypair,
];
const idOf = (k: Keypair): string => signerId(ed25519Signer(C.ed25519Verifier, k.rawPublicKey()));
const run = { server, network, directory: TESTNET_POLICIES, payer: funder, units };

const live = (account: string) =>
  readSmartState(server, network, account, source, TESTNET_POLICIES, { units });

async function approve(p: Proposal, k: Keypair): Promise<Proposal> {
  const state = await live(p.treasury);
  const approvals: ApprovalData[] = p.chunks.map((chunk) => ({
    scheme: "smart",
    approval: signEd25519(chunk.signable as SmartProposal, k, C.ed25519Verifier),
  }));
  return addApprovalSession(
    p,
    { signer: idOf(k), approvals },
    { now: now(), ledger: state.ledger, rules: state.rules },
  );
}

async function refresh(
  p: Proposal,
): Promise<{ p: Proposal; rv: ReturnType<typeof revalidateProposal> }> {
  const rv = revalidateProposal(p, await live(p.treasury));
  return { p: applyRevalidation(p, rv, now()), rv };
}

/** A governance change on the account itself, as the same kind of proposal, approved by `by` and run. */
async function govern(
  account: string,
  call: SmartCall,
  by: Keypair[],
  label: string,
  said?: (text: string) => void,
): Promise<Proposal> {
  let g = await createSmartProposal(server, network, {
    account,
    creator: source,
    sourceAccount: source,
    calls: [call],
    ruleIds: [0],
    now: now(),
    label,
    directory: TESTNET_POLICIES,
    units,
  });
  g = openProposal(g, now());
  said?.(inspectProposal(g, await live(account)).chunks[0]?.decode.lines[0]?.text ?? "");
  for (const k of by) g = await approve(g, k);
  g = (await refresh(g)).p;
  g = await executeSmartProposal(g, run);
  if (g.status !== "executed") throw new Error(`${label} ended ${g.status}`);
  return g;
}

let account = "";
await setup(
  "deploy a treasury with signers A, B, C and two approvals needed, then fund it",
  async () => {
    const d = await deploySmartAccount(server, network, funder, {
      wasmHash: C.accountWasmHash,
      signers: [a, b, c].map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
      policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
    });
    account = d.account;
    await sendNative(funder, account, 100n * XLM);
    return `${account} ${explorer(d.outcome.hash)}`;
  },
);
if (!account) finish("proposals");

let p!: Proposal;
await step("create one proposal with two payout chunks and open it", async () => {
  p = await createSmartProposal(server, network, {
    account,
    creator: source,
    sourceAccount: source,
    calls: [
      transferCall(C.nativeAsset, account, { to: payee.publicKey(), amount: 1n * XLM }),
      transferCall(C.nativeAsset, account, { to: payee.publicKey(), amount: 2n * XLM }),
    ],
    ruleIds: [0, 0],
    now: now(),
    label: "two payments, one proposal",
    directory: TESTNET_POLICIES,
    units,
  });
  verifyProposal(p);
  p = openProposal(p, now());
  return `id ${p.id.slice(0, 16)} status ${p.status}, ${p.chunks.length} chunks, digests ${p.chunks.map((x) => (x.signable as SmartProposal).digest.slice(0, 8)).join(" and ")}`;
});

await step(
  "signer C approves in one session: one approval for every chunk, not enough alone",
  async () => {
    p = await approve(p, c);
    const { p: next, rv } = await refresh(p);
    p = next;
    if (p.approvals.length !== 2)
      throw new Error(`expected 2 approval records, found ${p.approvals.length}`);
    if (rv.ready) throw new Error("one approval should not be enough");
    return `status ${p.status}; rule 0 has ${rv.chunks[0]?.rules[0]?.counted} of ${rv.chunks[0]?.rules[0]?.required}`;
  },
);

let removedTx = "";
await step(
  "governance removes signer C (approved by A and B through the same proposal model)",
  async () => {
    const rules = (await live(account)).rules;
    const rule0 = rules.find((r) => r.id === 0);
    const at = rule0?.signers.findIndex((s) => signerId(s) === idOf(c)) ?? -1;
    const registryId = rule0?.signerIds?.[at];
    let text = "";
    if (registryId === undefined) throw new Error("signer C was not found in rule 0");
    const g = await govern(
      account,
      { contract: account, function: "remove_signer", args: [u32(0), u32(registryId)] },
      [a, b],
      "remove signer C",
      (t) => {
        text = t;
      },
    );
    removedTx = g.chunks[0]?.txHash ?? "";
    return `${text} ${explorer(removedTx)}`;
  },
);

await step(
  "C's approvals no longer count, are left out of execution, and the proposal says so",
  async () => {
    const { p: next, rv } = await refresh(p);
    p = next;
    const standings = rv.chunks.flatMap((x) => x.approvals);
    if (standings.length !== 2 || standings.some((s) => s.counts || s.code !== "signer-removed")) {
      throw new Error(`unexpected standings ${JSON.stringify(standings)}`);
    }
    if (rv.chunks.some((x) => x.usable.length !== 0))
      throw new Error("a removed signer's approval would still be attached");
    if (!p.approvals.every((r) => r.lapsedAt !== undefined))
      throw new Error("the lapse was not recorded");
    return `${standings[0]?.message} (status ${p.status}, lapse recorded at ledger ${p.approvals[0]?.lapsedAt})`;
  },
);

await step(
  "governance adds C back; the old approvals count again and are flagged as revived",
  async () => {
    const g = await govern(
      account,
      {
        contract: account,
        function: "add_signer",
        args: [u32(0), signerScVal(ed25519Signer(C.ed25519Verifier, c.rawPublicKey()))],
      },
      [a, b],
      "add signer C back",
    );
    const { p: next, rv } = await refresh(p);
    p = next;
    const standings = rv.chunks.flatMap((x) => x.approvals);
    if (standings.length !== 2 || standings.some((s) => !s.counts || !s.revived)) {
      throw new Error(`unexpected standings ${JSON.stringify(standings)}`);
    }
    if (!rv.findings.some((f) => f.code === "approval-revived"))
      throw new Error("the proposal does not state the revival");
    const view = inspectProposal(p, await live(account));
    if (!view.signers.some((x) => x.revived)) throw new Error("the view does not show the revival");
    return `${standings[0]?.message} ${explorer(g.chunks[0]?.txHash ?? "")}`;
  },
);

await step("A approves too; with the revived approval of C the proposal is ready", async () => {
  p = await approve(p, a);
  const { p: next, rv } = await refresh(p);
  p = next;
  if (!rv.ready || p.status !== "ready") throw new Error(`not ready: ${p.status}`);
  return `status ${p.status}; counted ${rv.chunks.map((x) => x.rules[0]?.counted).join(" and ")} of ${rv.chunks[0]?.rules[0]?.required}`;
});

await step("chunk 1 runs and is recorded; the proposal is executing", async () => {
  p = await executeNextSmartChunk(p, run);
  if (
    p.chunks[0]?.state !== "executed" ||
    p.chunks[1]?.state !== "pending" ||
    p.status !== "executing"
  ) {
    throw new Error(`unexpected state ${p.status} ${p.chunks.map((x) => x.state).join(",")}`);
  }
  return `status ${p.status}, chunk 1 ${explorer(p.chunks[0]?.txHash ?? "")}`;
});

await step(
  "governance removes A mid-run: the proposal becomes partially executed and chunk 1 is never run again",
  async () => {
    const rules = (await live(account)).rules;
    const rule0 = rules.find((r) => r.id === 0);
    const at = rule0?.signers.findIndex((s) => signerId(s) === idOf(a)) ?? -1;
    const registryId = rule0?.signerIds?.[at];
    if (registryId === undefined) throw new Error("signer A was not found in rule 0");
    await govern(
      account,
      { contract: account, function: "remove_signer", args: [u32(0), u32(registryId)] },
      [b, c],
      "remove signer A",
    );
    const { p: next } = await refresh(p);
    p = next;
    if (p.status !== "partially-executed") throw new Error(`status is ${p.status}`);
    let refused = "";
    try {
      beginChunk(p, 0, { txHash: "00", at: now(), validUntil: now() });
    } catch (e) {
      refused = (e as Error).message;
    }
    if (!refused) throw new Error("an executed chunk could be begun again");
    let blocked = "";
    try {
      await executeNextSmartChunk(p, run);
    } catch (e) {
      if (!(e instanceof ChunkNotRunnable)) throw e;
      blocked = e.message;
    }
    if (!blocked) throw new Error("chunk 2 ran without enough approvals");
    return `status ${p.status}; chunk 1 stays executed (${refused}); chunk 2 refused: ${blocked}`;
  },
);

await step(
  "governance adds A back; the run resumes with chunk 2 only and the proposal is executed",
  async () => {
    await govern(
      account,
      {
        contract: account,
        function: "add_signer",
        args: [u32(0), signerScVal(ed25519Signer(C.ed25519Verifier, a.rawPublicKey()))],
      },
      [b, c],
      "add signer A back",
    );
    const { p: next, rv } = await refresh(p);
    p = next;
    if (!rv.findings.some((f) => f.code === "approval-revived"))
      throw new Error("A's revival is not stated");
    const before = p.chunks[0]?.txHash;
    p = await executeSmartProposal(p, run);
    if (p.status !== "executed") throw new Error(`status is ${p.status}`);
    if (p.chunks[0]?.txHash !== before) throw new Error("chunk 1 was run again");
    verifyProposal(p);
    return `status ${p.status}; chunk 2 ${explorer(p.chunks[1]?.txHash ?? "")}; history ${p.history.map((h) => h.to).join(" > ")}`;
  },
);

// The spending limit, checked at creation and again before execution.
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const approveAll = ed25519Approver(keys, C.ed25519Verifier, 3);
let limited = "";
let payoutRule = 0;
await setup("a treasury from the safe template with a 100 XLM limit, funded", async () => {
  const r = await setupSafeTreasury(server, network, {
    template: {
      signers: keys.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
      tokens: [{ contract: C.nativeAsset, label: "XLM", limit: 100n * XLM }],
    },
    deployer: funder,
    approve: approveAll,
  });
  limited = r.account;
  const rules = (await live(limited)).rules;
  payoutRule = (rules.find((x) => x.name === "payout XLM") as { id: number }).id;
  await sendNative(funder, limited, 300n * XLM);
  return `${limited} payout rule ${payoutRule}`;
});
const lines = (n: number, xlm: bigint): PayoutLine[] =>
  Array.from({ length: n }, () => ({ to: payee.publicKey(), amount: xlm * XLM }));
const payout = (n: number, xlm: bigint, label: string): Promise<Proposal> =>
  createSmartProposal(server, network, {
    account: limited,
    creator: source,
    sourceAccount: source,
    calls: lines(n, xlm).map((l) => transferCall(C.nativeAsset, limited, l)),
    ruleIds: Array<number>(n).fill(payoutRule),
    now: now(),
    label,
    directory: TESTNET_POLICIES,
    units,
  });
const approveWith = async (q: Proposal, who: Keypair[]): Promise<Proposal> => {
  for (const k of who) {
    const state = await live(limited);
    q = await addApprovalSession(
      q,
      {
        signer: idOf(k),
        approvals: q.chunks.map((chunk) => ({
          scheme: "smart" as const,
          approval: signEd25519(chunk.signable as SmartProposal, k, C.ed25519Verifier),
        })),
      },
      { now: now(), ledger: state.ledger, rules: state.rules },
    );
  }
  return await (async () => {
    const rv = revalidateProposal(q, await live(limited));
    return applyRevalidation(q, rv, now());
  })();
};
await refusal(
  "creation refuses a payout of 120 XLM against a 100 XLM limit, naming the limit",
  () => payout(2, 60n, "too big"),
  /limit is free right now/,
);
let big!: Proposal;
await step("creation accepts 80 XLM in two chunks and records the headroom it saw", async () => {
  big = openProposal(await payout(2, 40n, "80 XLM"), now());
  big = await approveWith(big, [keys[0] as Keypair, keys[1] as Keypair]);
  const h = big.headroom?.[0];
  if (!h || h.total !== (80n * XLM).toString() || big.status !== "ready")
    throw new Error(`unexpected ${JSON.stringify(h)} ${big.status}`);
  return `status ${big.status}, limit ${BigInt(h.limit) / XLM} XLM, free ${BigInt(h.remaining) / XLM} XLM, proposal total ${BigInt(h.total) / XLM} XLM`;
});
await step("another 40 XLM payout runs first and uses up headroom", async () => {
  let small = openProposal(await payout(1, 40n, "40 XLM"), now());
  small = await approveWith(small, [keys[0] as Keypair, keys[1] as Keypair]);
  small = await executeSmartProposal(small, run);
  if (small.status !== "executed") throw new Error(`status ${small.status}`);
  return explorer(small.chunks[0]?.txHash ?? "");
});
await step(
  "before execution the 80 XLM proposal is checked again and held, nothing is sent",
  async () => {
    let held = "";
    try {
      await executeNextSmartChunk(big, run);
    } catch (e) {
      if (!(e instanceof ChunkNotRunnable)) throw e;
      held = e.message;
    }
    if (!held) throw new Error("the proposal ran although the limit no longer fits");
    if (!nextChunk(big) || big.chunks.some((x) => x.state !== "pending"))
      throw new Error("a chunk was touched");
    return held.slice(0, 220);
  },
);
finish("proposals");
