import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  address,
  batchRuleIds,
  batchTransferCall,
  TESTNET_CONTRACTS as C,
  checkPayoutFits,
  deployContract,
  deploySmartAccount,
  diffRules,
  draftBatchPayout,
  draftSmartProposal,
  draftTransferPayout,
  ed25519Signer,
  fetchEnforcedSpends,
  headroomFromEvents,
  i128,
  lintRules,
  type PayoutLine,
  parseAccountEntry,
  policiesMap,
  prepareExecution,
  type RuleView,
  readAccountRules,
  readHeadroom,
  SpendingHistoryIncomplete,
  scopeScVal,
  setupSafeTreasury,
  signerScVal,
  spendingLimitParams,
  splitIntoChunks,
  submitExecution,
  summarizeContexts,
  TESTNET_POLICIES,
  templateRules,
  thresholdParams,
  u32,
  uploadWasm,
  vec,
  voidVal,
  xdrString,
} from "@motion-carried/core";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  createAccounts,
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  refusal,
  Skip,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * A treasury set up from the safe template, then attacked: the claims that make
 * its spending limit a real limit, checked against testnet.
 */
/** The built contract, or the copy kept in the repository for a clone that has no Rust toolchain. */
const wasmPath = [
  "../../../contracts/target/wasm32v1-none/release/motion_carried_batch.wasm",
  "../../../contracts/artifacts/motion_carried_batch.wasm",
]
  .map((p) => fileURLToPath(new URL(p, import.meta.url)))
  .find((p) => existsSync(p)) as string;
const XLM_UNIT = { symbol: "XLM", decimals: 7 } as const;
const LIMIT = 200n * XLM;

const funder = await funded("large");
const keys = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
const signers = keys.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey()));
const approveWith = (count: number) => ed25519Approver(keys, C.ed25519Verifier, count);

let batch = "";
await setup("deploy the batch payout contract", async () => {
  const up = await uploadWasm(server, network, funder, readFileSync(wasmPath));
  const dep = await deployContract(server, network, funder, up.wasmHash);
  batch = dep.contract;
  return `${batch} ${explorer(dep.outcome.hash)}`;
});

const template = {
  signers,
  tokens: [{ contract: C.nativeAsset, label: "XLM", limit: LIMIT }],
  batchContract: batch,
};

let account = "";
const startLedger = (await server.getLatestLedger()).sequence;
await setup("set up the treasury from the safe template (no Default rule at the end)", async () => {
  const r = await setupSafeTreasury(server, network, {
    template,
    deployer: funder,
    approve: approveWith(4),
    onStep: (s) =>
      console.log(
        `     ${s.step}${s.txHash ? ` ${explorer(s.txHash)}` : ""}${s.detail ? ` ${s.detail}` : ""}`,
      ),
  });
  account = r.account;
  return `${account}, ${r.steps.length} steps`;
});
if (!account) finish("safe treasury");

const readRules = (): Promise<RuleView[]> =>
  readAccountRules(server, network, TESTNET_POLICIES, account, funder.publicKey());
let rules: RuleView[] = [];
await step(
  "final rule set read from the chain: no Default; governance, payout and batch with the intended policies",
  async () => {
    rules = await readRules();
    if (rules.some((r) => r.scope.kind === "default")) throw new Error("a Default rule is present");
    const problems = diffRules(rules, templateRules(template, account), TESTNET_POLICIES);
    if (problems.length > 0) throw new Error(problems.join("; "));
    const f = lintRules(rules, { account, batchContracts: [batch] });
    const bad = f.filter((x) => x.severity !== "info");
    if (bad.length > 0) throw new Error(`linter findings: ${bad.map((x) => x.code).join(", ")}`);
    return rules
      .map(
        (r) =>
          `${r.id}:${r.name} (${r.policies.map((p) => (p.kind === "threshold" ? `${p.threshold}-of-${r.signers.length}` : p.kind === "spending-limit" ? `limit ${Number(p.limit) / 1e7} XLM` : p.kind)).join(", ")})`,
      )
      .join("; ");
  },
);
const idOf = (name: string): number => (rules.find((r) => r.name === name) as RuleView).id;
const govId = idOf("governance");
const payoutId = idOf("payout XLM");
const batchId = idOf("batch");

await setup("fund the treasury with 1000 XLM", async () =>
  explorer(await sendNative(funder, account, 1000n * XLM)),
);

// Recipients: seven existing accounts, an M address over the first, a W address over a contract that is not ours.
const gs = Array.from({ length: 7 }, () => Keypair.random());
await setup("create recipient accounts", async () => explorer(await createAccounts(funder, gs)));
const idBytes = (n: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(n);
  return b;
};
const muxedAccount = StrKey.encodeMed25519PublicKey(
  Buffer.concat([gs[0]?.rawPublicKey() as Buffer, idBytes(4242n)]),
);
const muxedContract = StrKey.encodeMuxedContract(
  Buffer.concat([StrKey.decodeContract(C.ed25519Verifier), idBytes(77n)]),
);
const eightLines = (each: bigint): PayoutLine[] => [
  { to: muxedAccount, amount: each },
  { to: muxedContract, amount: each },
  ...gs.slice(1).map((g) => ({ to: g.publicKey(), amount: each })),
];
const sourceAccount = funder.publicKey();

await step(
  "batch payout of 8 (one M, one W): root under the batch rule, transfers under the payout rule",
  async () => {
    const draft = await draftBatchPayout(server, network, {
      account,
      token: C.nativeAsset,
      batch,
      lines: eightLines(10n * XLM),
      batchRuleId: batchId,
      payoutRuleId: payoutId,
      sourceAccount,
    });
    const p = draft.proposal;
    const contexts = summarizeContexts(parseAccountEntry(p));
    const expected = batchRuleIds(batchId, payoutId, 8);
    if (JSON.stringify(p.ruleIds) !== JSON.stringify(expected))
      throw new Error("rule ids are not root=batch, transfers=payout");
    const ready = await prepareExecution(server, p, await approveWith(3)(p), {
      payer: sourceAccount,
    });
    const out = await submitExecution(server, ready, funder);
    if (out.status !== "SUCCESS") throw new Error(`failed on chain ${out.hash}`);
    return `${contexts.length} contexts, rule ids [${p.ruleIds.join(",")}], ${draft.notes.length} signer notes, ${explorer(out.hash)}`;
  },
);

// Bypass attempts: the same transfers under a rule that must not authorize them.
const attemptBatch = async (ruleIds: number[], each = 1n * XLM): Promise<unknown> => {
  const { proposal } = await draftSmartProposal(server, network, {
    account,
    call: batchTransferCall(batch, C.nativeAsset, account, eightLines(each)),
    ruleIds,
    sourceAccount,
  });
  return prepareExecution(server, proposal, await approveWith(3)(proposal), {
    payer: sourceAccount,
  });
};
await refusal(
  "bypass: transfers declared under the batch rule are refused",
  () => attemptBatch(batchRuleIds(batchId, batchId, 8)),
  /No selected rule accepts this call/,
);
await refusal(
  "bypass: transfers declared under the governance rule are refused",
  () => attemptBatch(batchRuleIds(batchId, govId, 8)),
  /No selected rule accepts this call/,
);
await refusal(
  "bypass: transfers declared under a nonexistent rule id are refused",
  () => attemptBatch(batchRuleIds(batchId, 99, 8)),
  /does not exist/,
);
await refusal(
  "bypass: the removed Default rule (id 0) is gone",
  () => attemptBatch(batchRuleIds(0, 0, 8)),
  /does not exist/,
);
await refusal(
  "bypass: the whole batch declared under the payout rule is refused",
  () => attemptBatch(batchRuleIds(payoutId, payoutId, 8)),
  /No selected rule accepts this call/,
);
await refusal(
  "a single transfer under the governance rule is refused",
  async () => {
    const { proposal } = await draftTransferPayout(server, network, {
      account,
      token: C.nativeAsset,
      line: { to: gs[1]?.publicKey() as string, amount: XLM },
      payoutRuleId: govId,
      sourceAccount,
    });
    return prepareExecution(server, proposal, await approveWith(3)(proposal), {
      payer: sourceAccount,
    });
  },
  /No selected rule accepts this call/,
);
await refusal(
  "a batch over the spending limit is refused (8 x 30 XLM against 120 XLM left)",
  () => attemptBatch(batchRuleIds(batchId, payoutId, 8), 30n * XLM),
  /spending limit/,
);

await step(
  "linter on this account: no findings; linter on an account with a Default rule: the bypass",
  async () => {
    const clean = lintRules(await readRules(), { account, batchContracts: [batch] }).filter(
      (f) => f.severity !== "info",
    );
    if (clean.length > 0)
      throw new Error(`unexpected findings: ${clean.map((f) => f.code).join(", ")}`);
    // The old shape: Default rule plus a limited token rule.
    const old = await deploySmartAccount(server, network, funder, {
      wasmHash: C.accountWasmHash,
      signers,
      policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
    });
    const { proposal } = await draftSmartProposal(server, network, {
      account: old.account,
      call: {
        contract: old.account,
        function: "add_context_rule",
        args: [
          scopeScVal({ kind: "call", contract: C.nativeAsset }),
          xdrString("limited XLM"),
          voidVal(),
          vec(signers.map(signerScVal)),
          policiesMap([
            { policy: C.thresholdPolicy, params: thresholdParams(2) },
            { policy: C.spendingLimitPolicy, params: spendingLimitParams(100n * XLM, 17_280) },
          ]),
        ],
      },
      ruleIds: 0,
      sourceAccount,
    });
    const ready = await prepareExecution(server, proposal, await approveWith(2)(proposal), {
      payer: sourceAccount,
    });
    const out = await submitExecution(server, ready, funder);
    if (out.status !== "SUCCESS") throw new Error("could not build the old shape");
    await sendNative(funder, old.account, 500n * XLM);
    const oldRules = await readAccountRules(
      server,
      network,
      TESTNET_POLICIES,
      old.account,
      sourceAccount,
    );
    const findings = lintRules(oldRules, { account: old.account, batchContracts: [] });
    const bypass = findings.find((f) => f.code === "default-bypasses-limit");
    if (!bypass) throw new Error("the linter did not report the bypass");
    // And the bypass is real: 150 XLM under the Default rule passes while the limit is 100.
    const draft = await draftSmartProposal(server, network, {
      account: old.account,
      call: {
        contract: C.nativeAsset,
        function: "transfer",
        args: [address(old.account), address(gs[1]?.publicKey() as string), i128(150n * XLM)],
      },
      ruleIds: 0,
      sourceAccount,
    });
    await prepareExecution(server, draft.proposal, await approveWith(3)(draft.proposal), {
      payer: sourceAccount,
    });
    return `old account ${old.account}: ${bypass.message.slice(0, 110)}... and 150 XLM passes the 100 XLM limit under rule 0`;
  },
);

// Governance only through its rule.
const newSigner = Keypair.random();
const addSignerCall = (ruleIds: number) =>
  draftSmartProposal(server, network, {
    account,
    call: {
      contract: account,
      function: "add_signer",
      args: [u32(govId), signerScVal(ed25519Signer(C.ed25519Verifier, newSigner.rawPublicKey()))],
    },
    ruleIds,
    sourceAccount,
  });
await refusal(
  "governance: adding a signer under the payout rule is refused",
  async () => {
    const { proposal } = await addSignerCall(payoutId);
    return prepareExecution(server, proposal, await approveWith(3)(proposal), {
      payer: sourceAccount,
    });
  },
  /No selected rule accepts this call/,
);
await refusal(
  "governance: adding a signer under the governance rule below its threshold (3 of 4) is refused",
  async () => {
    const { proposal } = await addSignerCall(govId);
    return prepareExecution(server, proposal, await approveWith(3)(proposal), {
      payer: sourceAccount,
    });
  },
  /Not enough signers/,
);
await step(
  "governance: adding a signer under the governance rule at its threshold (4) succeeds",
  async () => {
    const { proposal } = await addSignerCall(govId);
    const ready = await prepareExecution(server, proposal, await approveWith(4)(proposal), {
      payer: sourceAccount,
    });
    const out = await submitExecution(server, ready, funder);
    if (out.status !== "SUCCESS") throw new Error(`failed on chain ${out.hash}`);
    const after = (await readRules()).find((r) => r.id === govId) as RuleView;
    if (after.signers.length !== 5)
      throw new Error(`expected 5 governance signers, found ${after.signers.length}`);
    return `governance rule now has ${after.signers.length} signers ${explorer(out.hash)}`;
  },
);

// Headroom.
await step(
  "headroom: the policy view and the event fallback agree, and 80 XLM is counted",
  async () => {
    const h = await readHeadroom(server, network, {
      policy: C.spendingLimitPolicy,
      account,
      ruleId: payoutId,
      source: sourceAccount,
    });
    if (h.spent !== 80n * XLM) throw new Error(`policy view says ${h.spent} spent`);
    let spends: Awaited<ReturnType<typeof fetchEnforcedSpends>>;
    try {
      spends = await fetchEnforcedSpends(server, {
        policy: C.spendingLimitPolicy,
        account,
        ruleId: payoutId,
        startLedger,
      });
    } catch (e) {
      // The node holds too little history to cross-check; the policy's own view above is the answer.
      if (e instanceof SpendingHistoryIncomplete) {
        throw new Skip(
          `the policy view says ${h.spent / XLM} XLM spent, but the node holds too little history for the event cross-check: ${e.message}`,
        );
      }
      throw e;
    }
    const viaEvents = headroomFromEvents(spends, h.limit, h.periodLedgers, h.ledger);
    if (viaEvents.spent !== h.spent)
      throw new Error(`events say ${viaEvents.spent}, the policy view says ${h.spent}`);
    return `limit ${h.limit / XLM} XLM, spent ${h.spent / XLM} XLM, remaining ${h.remaining / XLM} XLM (${h.source}); events agree (${spends.length} events)`;
  },
);
await step(
  "headroom: a 3-chunk payout of 150 XLM is refused before any signature, with how much fits and when",
  async () => {
    const h = await readHeadroom(server, network, {
      policy: C.spendingLimitPolicy,
      account,
      ruleId: payoutId,
      source: sourceAccount,
    });
    const lines: PayoutLine[] = Array.from({ length: 24 }, (_, i) => ({
      to: gs[(i % 6) + 1]?.publicKey() as string,
      amount: 62_500_000n,
    }));
    const chunks = splitIntoChunks(lines, 8);
    const total = chunks.flat().reduce((s, l) => s + l.amount, 0n);
    const fit = checkPayoutFits(h, total, XLM_UNIT);
    if (fit.fits || chunks.length !== 3) throw new Error("the pre-check let it through");
    return `${chunks.length} chunks, total ${Number(total) / 1e7} XLM: ${fit.message}`;
  },
);
await step(
  "headroom: the boundary agrees with the chain (exactly what is left passes, one stroop more is refused)",
  async () => {
    const h = await readHeadroom(server, network, {
      policy: C.spendingLimitPolicy,
      account,
      ruleId: payoutId,
      source: sourceAccount,
    });
    const exact = h.remaining;
    const spread = (total: bigint): PayoutLine[] => {
      const lines = eightLines(total / 8n);
      const rest = total - (total / 8n) * 8n;
      return lines.map((l, i) => (i === 0 ? { ...l, amount: l.amount + rest } : l));
    };
    const run = async (total: bigint): Promise<void> => {
      const d = await draftBatchPayout(server, network, {
        account,
        token: C.nativeAsset,
        batch,
        lines: spread(total),
        batchRuleId: batchId,
        payoutRuleId: payoutId,
        sourceAccount,
      });
      await prepareExecution(server, d.proposal, await approveWith(3)(d.proposal), {
        payer: sourceAccount,
      });
    };
    if (!checkPayoutFits(h, exact).fits) throw new Error("pre-check refused the exact remainder");
    await run(exact);
    if (checkPayoutFits(h, exact + 1n).fits)
      throw new Error("pre-check accepted one stroop too much");
    let refused = false;
    try {
      await run(exact + 1n);
    } catch (e) {
      refused = /spending limit/.test((e as Error).message);
    }
    if (!refused) throw new Error("the chain accepted one stroop over the limit");
    return `${Number(exact) / 1e7} XLM passes, ${Number(exact + 1n) / 1e7} XLM is refused by the policy, as the pre-check says`;
  },
);

// Recipient guards.
const refuseRecipient = (what: string, to: string, re: RegExp) =>
  refusal(
    `recipient guard: ${what} is refused before any simulation`,
    () =>
      draftBatchPayout(server, network, {
        account,
        token: C.nativeAsset,
        batch,
        lines: [
          { to: gs[1]?.publicKey() as string, amount: XLM },
          { to, amount: XLM },
        ],
        batchRuleId: batchId,
        payoutRuleId: payoutId,
        sourceAccount,
      }),
    re,
  );
await refuseRecipient("the batch contract", batch, /lost forever/);
await refuseRecipient("the token contract", C.nativeAsset, /token contract itself/);
await refuseRecipient("the treasury itself", account, /treasury itself/);
await refuseRecipient(
  "a muxed address of the batch contract",
  StrKey.encodeMuxedContract(Buffer.concat([StrKey.decodeContract(batch), idBytes(5n)])),
  /lost forever/,
);
finish("safe treasury");
