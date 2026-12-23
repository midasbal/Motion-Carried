import {
  type ApprovalData,
  addApprovalSession,
  addressCredentials,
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
  nonceConsumed,
  openProposal,
  type PayoutLine,
  type Proposal,
  parseAccountEntry,
  policiesMap,
  readHeadroom,
  readSmartState,
  revalidateProposal,
  type SmartCall,
  type SmartProposal,
  scopeScVal,
  setupSafeTreasury,
  signEd25519,
  signerId,
  signerScVal,
  TESTNET_POLICIES,
  TransitionRefused,
  thresholdParams,
  transferCall,
  u32,
  vec,
  verifyProposal,
  voidVal,
  xdrString,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import {
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  onChain,
  refusal,
  sendNative,
  server,
  setup,
  step,
  waitForLedgerPast,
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

/** What the payee holds, in stroops, read from the chain. */
const payeeHolds = async (): Promise<bigint> =>
  BigInt((await server.getAccountEntry(payee.publicKey())).balance.toString());
/** What anything sent would move: the paying key's sequence number and what the payee holds. */
const chainMarks = async (): Promise<string> =>
  `paying key at ${(await server.getAccount(source)).sequenceNumber()}, payee holds ${await payeeHolds()}`;

/** True when rule 0 of the treasury names this key, as the chain reads now. */
async function inRuleZero(account: string, k: Keypair): Promise<boolean> {
  const rule0 = (await live(account)).rules.find((r) => r.id === 0);
  return rule0?.signers.some((s) => signerId(s) === idOf(k)) === true;
}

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
  /** The rule the governance call is approved under (rule 0 unless it has ended). */
  ruleId = 0,
): Promise<Proposal> {
  let g = await createSmartProposal(server, network, {
    account,
    creator: source,
    sourceAccount: source,
    calls: [call],
    ruleIds: [ruleId],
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
  if (p.chunks.length !== 2 || p.status !== "collecting")
    throw new Error(`${p.chunks.length} chunks, status ${p.status}`);
  return `id ${p.id.slice(0, 16)} status ${p.status}, ${p.chunks.length} chunks, digests ${p.chunks.map((x) => (x.signable as SmartProposal).digest.slice(0, 8)).join(" and ")}`;
});

await step(
  "signer C approves in one session: one approval for every chunk, not enough alone",
  async () => {
    p = await approve(p, c);
    const { p: next, rv } = await refresh(p);
    p = next;
    const records = p.approvals.map((r) => `${r.signer} ${r.chunk}`).sort();
    if (records.join() !== [`${idOf(c)} 0`, `${idOf(c)} 1`].join())
      throw new Error(`expected one approval of C for each chunk, found ${records.join()}`);
    const short = rv.chunks.every((x) => x.rules[0]?.counted === 1 && x.rules[0]?.required === 2);
    if (rv.ready || !short) throw new Error("one approval should not be enough");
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
    if (await inRuleZero(account, c)) throw new Error("rule 0 still names signer C");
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
    const state = await live(account);
    const rule0 = state.rules.find((r) => r.id === 0);
    if (!rule0?.signers.some((x) => signerId(x) === idOf(c)))
      throw new Error("rule 0 does not name signer C again");
    const view = inspectProposal(p, state);
    if (!view.signers.some((x) => x.revived)) throw new Error("the view does not show the revival");
    return `${standings[0]?.message} ${explorer(g.chunks[0]?.txHash ?? "")}`;
  },
);

await step("A approves too; with the revived approval of C the proposal is ready", async () => {
  p = await approve(p, a);
  const { p: next, rv } = await refresh(p);
  p = next;
  if (!rv.ready || p.status !== "ready") throw new Error(`not ready: ${p.status}`);
  for (const chunk of rv.chunks) {
    const by = chunk.usable.map((i) => p.approvals[i]?.signer).sort();
    if (by.join() !== [idOf(a), idOf(c)].sort().join())
      throw new Error(`the approvals that count are by ${by.join()}, not by A and C`);
  }
  return `status ${p.status}; counted ${rv.chunks.map((x) => x.rules[0]?.counted).join(" and ")} of ${rv.chunks[0]?.rules[0]?.required}`;
});

await step("chunk 1 runs and is recorded; the proposal is executing", async () => {
  const before = await payeeHolds();
  p = await executeNextSmartChunk(p, run);
  if (
    p.chunks[0]?.state !== "executed" ||
    p.chunks[1]?.state !== "pending" ||
    p.status !== "executing"
  ) {
    throw new Error(`unexpected state ${p.status} ${p.chunks.map((x) => x.state).join(",")}`);
  }
  if (!(await onChain(p.chunks[0]?.txHash ?? ""))) throw new Error("chunk 1 is not on the chain");
  const paid = (await payeeHolds()) - before;
  if (paid !== 1n * XLM) throw new Error(`the payee received ${paid} stroops, not 1 XLM`);
  return `status ${p.status}, chunk 1 ${explorer(p.chunks[0]?.txHash ?? "")}`;
});

await step(
  "governance removes A mid-run: the proposal becomes partially executed, chunk 1 cannot be started again, and chunk 2 is held with nothing sent",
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
      if (!(e instanceof TransitionRefused)) throw e;
      refused = e.message;
    }
    if (!/^Chunk 1 is executed and cannot become submitted/.test(refused))
      throw new Error(`an executed chunk was not refused as executed: ${refused}`);
    const marks = await chainMarks();
    let blocked = "";
    try {
      await executeNextSmartChunk(p, run);
    } catch (e) {
      if (!(e instanceof ChunkNotRunnable)) throw e;
      blocked = e.message;
    }
    if (!/has 1 of 2 approvals that count/.test(blocked))
      throw new Error(`chunk 2 was not held for want of approvals: ${blocked || "it ran"}`);
    const moved = await chainMarks();
    if (moved !== marks) throw new Error(`something was sent: ${marks}, then ${moved}`);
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
    const held = await payeeHolds();
    p = await executeSmartProposal(p, run);
    if (p.status !== "executed") throw new Error(`status is ${p.status}`);
    if (p.chunks[0]?.txHash !== before) throw new Error("chunk 1 was run again");
    if (!(await onChain(p.chunks[1]?.txHash ?? ""))) throw new Error("chunk 2 is not on the chain");
    const paid = (await payeeHolds()) - held;
    if (paid !== 2n * XLM)
      throw new Error(`the run paid ${paid} stroops, not chunk 2's 2 XLM only`);
    verifyProposal(p);
    return `status ${p.status}; chunk 2 ${explorer(p.chunks[1]?.txHash ?? "")}; history ${p.history.map((h) => h.to).join(" > ")}`;
  },
);

await step(
  "an approval added after a chunk ran: the signer who replaces the one that left approves the chunks still open and the run finishes",
  async () => {
    const registryOf = async (k: Keypair): Promise<number> => {
      const rule0 = (await live(account)).rules.find((r) => r.id === 0);
      const at = rule0?.signers.findIndex((s) => signerId(s) === idOf(k)) ?? -1;
      const id = rule0?.signerIds?.[at];
      if (id === undefined) throw new Error("the signer is not in rule 0");
      return id;
    };
    let q = openProposal(
      await createSmartProposal(server, network, {
        account,
        creator: source,
        sourceAccount: source,
        calls: [
          transferCall(C.nativeAsset, account, { to: payee.publicKey(), amount: 1n * XLM }),
          transferCall(C.nativeAsset, account, { to: payee.publicKey(), amount: 1n * XLM }),
        ],
        ruleIds: [0, 0],
        now: now(),
        label: "offboarding while a payout is part-way",
        directory: TESTNET_POLICIES,
        units,
      }),
      now(),
    );
    q = await approve(await approve(q, a), b);
    q = (await refresh(q)).p;
    q = await executeNextSmartChunk(q, run);
    if (q.chunks[0]?.state !== "executed") throw new Error("chunk 1 did not run");
    await govern(
      account,
      { contract: account, function: "remove_signer", args: [u32(0), u32(await registryOf(b))] },
      [a, c],
      "offboard signer B",
    );
    const stuck = await refresh(q);
    q = stuck.p;
    if (q.status !== "partially-executed" || stuck.rv.ready)
      throw new Error(`after B left: ${q.status}, ready ${stuck.rv.ready}`);
    q = await approve(q, c);
    const done = await refresh(q);
    q = done.p;
    if (!done.rv.ready) throw new Error("A and C were not enough for the chunks still open");
    const before = q.chunks[0]?.txHash;
    q = await executeSmartProposal(q, run);
    if (q.status !== "executed" || q.chunks[0]?.txHash !== before)
      throw new Error(`the run ended ${q.status}`);
    verifyProposal(q);
    if (!(await onChain(q.chunks[1]?.txHash ?? ""))) throw new Error("chunk 2 is not on the chain");
    const mine = q.approvals.filter((r) => r.signer === idOf(c)).map((r) => r.chunk + 1);
    if (mine.join() !== "2") throw new Error(`C's approvals are for chunk ${mine.join()}`);
    return `C approved chunk ${mine.join(", ")} after chunk 1 ran; chunk 2 ${explorer(q.chunks[1]?.txHash ?? "")}`;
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
  /more than the whole limit of 100 XLM/,
  { retry: "read-only" },
);
let big!: Proposal;
await step("creation accepts 80 XLM in two chunks and records the headroom it saw", async () => {
  big = openProposal(await payout(2, 40n, "80 XLM"), now());
  big = await approveWith(big, [keys[0] as Keypair, keys[1] as Keypair]);
  const h = big.headroom?.[0];
  const whole = (100n * XLM).toString();
  if (
    !h ||
    h.total !== (80n * XLM).toString() ||
    h.limit !== whole ||
    h.remaining !== whole ||
    big.chunks.length !== 2 ||
    big.status !== "ready"
  )
    throw new Error(`unexpected ${JSON.stringify(h)} ${big.status}`);
  return `status ${big.status}, limit ${BigInt(h.limit) / XLM} XLM, free ${BigInt(h.remaining) / XLM} XLM, proposal total ${BigInt(h.total) / XLM} XLM`;
});
await step("another 40 XLM payout runs first and uses up headroom", async () => {
  let small = openProposal(await payout(1, 40n, "40 XLM"), now());
  small = await approveWith(small, [keys[0] as Keypair, keys[1] as Keypair]);
  small = await executeSmartProposal(small, run);
  if (small.status !== "executed") throw new Error(`status ${small.status}`);
  const room = await readHeadroom(server, network, {
    policy: C.spendingLimitPolicy,
    account: limited,
    ruleId: payoutRule,
    source,
  });
  if (room.spent !== 40n * XLM || room.remaining !== 60n * XLM)
    throw new Error(`the policy view has ${room.spent} spent and ${room.remaining} left`);
  return `${explorer(small.chunks[0]?.txHash ?? "")}; ${room.remaining / XLM} of 100 XLM left`;
});
await step(
  "before execution the 80 XLM proposal is checked again and held, nothing is sent",
  async () => {
    const marks = await chainMarks();
    let held = "";
    try {
      await executeNextSmartChunk(big, run);
    } catch (e) {
      if (!(e instanceof ChunkNotRunnable)) throw e;
      held = e.message;
    }
    if (
      !held.includes(`The chunks still to run spend 80 XLM under rule ${payoutRule}.`) ||
      !held.includes("only 60 XLM of the 100 XLM limit is free right now")
    )
      throw new Error(`not held for the spending limit: ${held || "it ran"}`);
    const moved = await chainMarks();
    if (moved !== marks) throw new Error(`something was sent: ${marks}, then ${moved}`);
    for (const chunk of big.chunks) {
      const signable = chunk.signable as SmartProposal;
      const nonce = addressCredentials(parseAccountEntry(signable))?.nonce.toString();
      if (nonce === undefined || (await nonceConsumed(server, limited, nonce)))
        throw new Error("the chain holds an authorization of the held proposal as used");
    }
    if (!nextChunk(big) || big.chunks.some((x) => x.state !== "pending"))
      throw new Error("a chunk was touched");
    return held.slice(0, 220);
  },
);
let heldAccount = "";
await setup(
  "a second treasury with a backup governance rule 1, so rule 0 can end and be extended",
  async () => {
    const d = await deploySmartAccount(server, network, funder, {
      wasmHash: C.accountWasmHash,
      signers: [a, b, c].map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey())),
      policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
    });
    heldAccount = d.account;
    await sendNative(funder, heldAccount, 20n * XLM);
    const g = await govern(
      heldAccount,
      {
        contract: heldAccount,
        function: "add_context_rule",
        args: [
          scopeScVal({ kind: "default" }),
          xdrString("backup"),
          voidVal(),
          vec(
            [a, b, c].map((k) => signerScVal(ed25519Signer(C.ed25519Verifier, k.rawPublicKey()))),
          ),
          policiesMap([{ policy: C.thresholdPolicy, params: thresholdParams(2) }]),
        ],
      },
      [a, b],
      "add the backup rule",
    );
    return `${heldAccount} ${explorer(g.chunks[0]?.txHash ?? "")}`;
  },
);
if (heldAccount) {
  await step(
    "a rule whose end has passed holds the proposal with its approvals; extending the rule revives it and it runs",
    async () => {
      let h = openProposal(
        await createSmartProposal(server, network, {
          account: heldAccount,
          creator: source,
          sourceAccount: source,
          calls: [
            transferCall(C.nativeAsset, heldAccount, { to: payee.publicKey(), amount: 1n * XLM }),
          ],
          ruleIds: [0],
          now: now(),
          label: "held by an ended rule",
          directory: TESTNET_POLICIES,
          units,
        }),
        now(),
      );
      h = await approve(await approve(h, a), b);
      h = (await refresh(h)).p;
      if (h.status !== "ready") throw new Error(`before the rule ended: ${h.status}`);
      const ends = (await live(heldAccount)).ledger + 8;
      await govern(
        heldAccount,
        {
          contract: heldAccount,
          function: "update_context_rule_valid_until",
          args: [u32(0), u32(ends)],
        },
        [a, b],
        "end rule 0 soon",
        undefined,
        1,
      );
      await waitForLedgerPast(ends + 1, {
        latest: async () => (await live(heldAccount)).ledger,
        pollMs: 4000,
      });
      const held = await refresh(h);
      h = held.p;
      if (!held.rv.held || held.rv.invalid || h.status === "invalidated")
        throw new Error(`the ended rule did not hold it: ${h.status}, held ${held.rv.held}`);
      if (h.approvals.length !== 2) throw new Error("the approvals were not kept");
      let said = "";
      try {
        await executeNextSmartChunk(h, run);
      } catch (e) {
        if (!(e instanceof ChunkNotRunnable)) throw e;
        said = e.message;
      }
      if (!new RegExp(`^Held: rule 0 "[^"]*" expired at ledger ${ends}\\.`).test(said))
        throw new Error(`the run did not say it is held by the ended rule: ${said}`);
      const g = await govern(
        heldAccount,
        {
          contract: heldAccount,
          function: "update_context_rule_valid_until",
          args: [u32(0), voidVal()],
        },
        [a, b],
        "extend rule 0",
        undefined,
        1,
      );
      const back = await refresh(h);
      h = back.p;
      if (!back.rv.ready) throw new Error("extending the rule did not lift the hold");
      h = await executeSmartProposal(h, run);
      if (h.status !== "executed") throw new Error(`the revived proposal ended ${h.status}`);
      if (!(await onChain(h.chunks[0]?.txHash ?? "")))
        throw new Error("the revived payout is not on the chain");
      return `held (${said.slice(0, 110)}); extended ${explorer(g.chunks[0]?.txHash ?? "")}; payout ${explorer(h.chunks[0]?.txHash ?? "")}`;
    },
  );
}
finish("proposals");
