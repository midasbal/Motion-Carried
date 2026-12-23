import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  address,
  batchRuleIds,
  batchTransferCall,
  TESTNET_CONTRACTS as C,
  CHUNK_SIZE_WITH_LIMIT,
  checkPayoutFits,
  createSmartPayout,
  deployContract,
  deploySmartAccount,
  describeProposal,
  diffRules,
  draftBatchPayout,
  draftSmartProposal,
  draftTransferPayout,
  ed25519Signer,
  evaluatePreflight,
  freshAccount,
  gatherFacts,
  i128,
  isKnownBatchWasm,
  lintRules,
  liveLintContext,
  NATIVE,
  type PayeeLine,
  type PayoutLine,
  PayoutRefused,
  PINNED_TESTNET_CONTRACTS,
  parseAccountEntry,
  policiesMap,
  prepareExecution,
  type RuleView,
  readAccountRules,
  readContract,
  readHeadroom,
  readWasmHashes,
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
import { Keypair, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { decodeEvidence } from "./checks.js";
import {
  createAccounts,
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  observed,
  refusal,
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
  // The claims below turn on 3 of 4 and 4 of 4, so the thresholds are set rather than defaulted.
  payoutThreshold: 3,
  governanceThreshold: 4,
  tokens: [{ contract: C.nativeAsset, label: "XLM", limit: LIMIT }],
  batchContract: batch,
};

let account = "";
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
    const f = lintRules(rules, await liveLintContext(server, account, rules));
    const bad = f.filter((x) => x.severity !== "info");
    if (bad.length > 0) throw new Error(`linter findings: ${bad.map((x) => x.code).join(", ")}`);
    // The intended rules, written out: what each may call, its threshold and its limit.
    const shape = (r: RuleView): string => {
      const threshold = r.policies.find((p) => p.kind === "threshold");
      const limit = r.policies.find((p) => p.kind === "spending-limit");
      const scope = r.scope.kind === "call" ? r.scope.contract : r.scope.kind;
      return `${r.name} ${scope} ${threshold?.threshold}-of-${r.signers.length} ${limit ? `${limit.limit}/${limit.periodLedgers}` : "no limit"}`;
    };
    const intended = [
      `governance ${account} 4-of-4 no limit`,
      `payout XLM ${C.nativeAsset} 3-of-4 ${200n * XLM}/17280`,
      `batch ${batch} 3-of-4 no limit`,
    ];
    const found = rules.map(shape);
    if (JSON.stringify([...found].sort()) !== JSON.stringify([...intended].sort()))
      throw new Error(`the rules on chain are: ${found.join("; ")}`);
    return rules
      .map(
        (r) =>
          `${r.id}:${r.name} (${r.policies.map((p) => (p.kind === "threshold" ? `${p.threshold}-of-${r.signers.length}` : p.kind === "spending-limit" ? `limit ${Number(p.limit) / 1e7} XLM` : p.kind)).join(", ")})`,
      )
      .join("; ");
  },
  { retry: "read-only" },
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
/** The ledger in which the first payout used its part of the spending limit. */
let spentAt = 0;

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
    spentAt = out.ledger;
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
  { retry: "read-only" },
);
await refusal(
  "bypass: transfers declared under the governance rule are refused",
  () => attemptBatch(batchRuleIds(batchId, govId, 8)),
  /No selected rule accepts this call/,
  { retry: "read-only" },
);
await refusal(
  "bypass: transfers declared under a nonexistent rule id are refused",
  () => attemptBatch(batchRuleIds(batchId, 99, 8)),
  /The chosen context rule does not exist/,
  { retry: "read-only" },
);
await refusal(
  "bypass: the removed Default rule (id 0) is gone",
  () => attemptBatch(batchRuleIds(0, 0, 8)),
  /The chosen context rule does not exist/,
  { retry: "read-only" },
);
await refusal(
  "bypass: the whole batch declared under the payout rule is refused",
  () => attemptBatch(batchRuleIds(payoutId, payoutId, 8)),
  /No selected rule accepts this call/,
  { retry: "read-only" },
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
  { retry: "read-only" },
);
await refusal(
  "a batch over the spending limit is refused (8 x 30 XLM against 120 XLM left)",
  async () => {
    const room = await readHeadroom(server, network, {
      policy: C.spendingLimitPolicy,
      account,
      ruleId: payoutId,
      source: sourceAccount,
    });
    if (room.remaining !== 120n * XLM)
      throw new Error(`the policy view has ${room.remaining} stroops left, not 120 XLM`);
    return attemptBatch(batchRuleIds(batchId, payoutId, 8), 30n * XLM);
  },
  /would exceed the spending limit/,
  { retry: "read-only" },
);

await step(
  "linter on this account: no warning or critical finding; linter on an account with a Default rule: the bypass",
  async () => {
    const liveRules = await readRules();
    const clean = lintRules(liveRules, await liveLintContext(server, account, liveRules)).filter(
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
    const findings = lintRules(oldRules, await liveLintContext(server, old.account, oldRules));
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
await step("headroom: the policy view counts the 80 XLM spent", async () => {
  const h = await readHeadroom(server, network, {
    policy: C.spendingLimitPolicy,
    account,
    ruleId: payoutId,
    source: sourceAccount,
  });
  if (h.spent !== 80n * XLM) throw new Error(`policy view says ${h.spent} spent`);
  return `limit ${h.limit / XLM} XLM, spent ${h.spent / XLM} XLM, remaining ${h.remaining / XLM} XLM (${h.source})`;
});
await step(
  "headroom: a 3-chunk payout of 150 XLM is refused before any signature, with how much fits and when",
  async () => {
    const lines: PayoutLine[] = Array.from({ length: 24 }, (_, i) => ({
      to: gs[(i % 6) + 1]?.publicKey() as string,
      amount: 62_500_000n,
    }));
    const chunks = splitIntoChunks(lines, CHUNK_SIZE_WITH_LIMIT);
    const total = lines.reduce((sum, l) => sum + l.amount, 0n);
    if (chunks.length !== 3 || total !== 150n * XLM)
      throw new Error(`the payout is ${chunks.length} chunks of ${total} stroops`);
    // The 80 XLM of the batch payout leave the 17280-ledger window then, and 150 XLM fit again.
    const fitsAt = spentAt + 17_280;
    const assertSays = (text: string): void => {
      const amounts =
        "This payout is 150 XLM but only 120 XLM of the 200 XLM limit is free right now";
      if (!text.includes(amounts)) throw new Error(`refused without the amounts: ${text}`);
      const when = /The rest fits in about [\d.]+ hours \(ledger (\d+)\)/.exec(text)?.[1];
      if (spentAt === 0 || Number(when) !== fitsAt)
        throw new Error(`expected the rest to fit at ledger ${fitsAt}: ${text}`);
    };
    // What `carried propose` checks before it drafts anything.
    const payees: PayeeLine[] = lines.map((l, i) => ({
      line: i + 1,
      to: l.to,
      amount: "6.25",
      asset: NATIVE,
    }));
    const facts = await gatherFacts(server, {
      lines: payees,
      treasury: account,
      kind: "smart",
      network,
      source: sourceAccount,
    });
    const headroom = await readHeadroom(server, network, {
      policy: C.spendingLimitPolicy,
      account,
      ruleId: payoutId,
      source: sourceAccount,
    });
    const report = evaluatePreflight(
      {
        kind: "smart",
        treasury: account,
        lines: payees,
        networkPassphrase: network.passphrase,
        smart: { batchContracts: [batch], headroom: { headroom, token: C.nativeAsset } },
      },
      facts,
    );
    const blocked = report.treasury.find((f) => f.code === "over-limit");
    if (report.ok || blocked?.severity !== "fail")
      throw new Error("the check before drafting did not block the payout");
    assertSays(blocked.message);
    // And the drafting itself, with the default expiry: the payout would fit before the approvals
    // expire, and the library still refuses it, naming the numbers and the ledger.
    const draftParams = {
      account,
      creator: sourceAccount,
      sourceAccount,
      token: C.nativeAsset,
      lines,
      payoutRuleId: payoutId,
      batch: { contract: batch, ruleId: batchId },
      now: Math.floor(Date.now() / 1000),
      directory: TESTNET_POLICIES,
      units: { [C.nativeAsset]: XLM_UNIT },
    };
    let refused = "";
    try {
      await createSmartPayout(server, network, draftParams);
    } catch (e) {
      if (!(e instanceof PayoutRefused)) throw e;
      refused = e.message;
    }
    if (!refused) throw new Error("the payout was drafted without allowFitsLater");
    assertSays(refused);
    if (
      !/before the approvals expire at ledger \d+/.test(refused) ||
      !refused.includes("allowFitsLater")
    )
      throw new Error(`the refusal does not say it fits before the approvals expire: ${refused}`);
    // The explicit option drafts the same payout, which then waits for the room.
    const later = await createSmartPayout(server, network, {
      ...draftParams,
      allowFitsLater: true,
    });
    if (later.chunks.length !== chunks.length)
      throw new Error(
        `allowFitsLater drafted ${later.chunks.length} chunks, expected ${chunks.length}`,
      );
    return `${chunks.length} chunks, refused by default (${blocked.message}); drafted with allowFitsLater`;
  },
);
await step(
  "headroom: the boundary agrees with the chain's simulation (exactly what is left simulates fine, one stroop more is refused by the spending limit)",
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
      refused = /would exceed the spending limit/.test((e as Error).message);
    }
    if (!refused) throw new Error("the chain accepted one stroop over the limit");
    return `${Number(exact) / 1e7} XLM passes, ${Number(exact + 1n) / 1e7} XLM is refused by the policy, as the pre-check says`;
  },
);

// Recipient guards.
const refuseRecipient = (what: string, to: string, re: RegExp) =>
  refusal(
    `recipient guard: ${what} is refused before any simulation`,
    async () => {
      // The same node, except that it counts a request to simulate and does not answer it.
      let simulations = 0;
      const watched = Object.create(server) as typeof server;
      watched.simulateTransaction = async () => {
        simulations++;
        throw new Error("a simulation was asked for");
      };
      try {
        return await draftBatchPayout(watched, network, {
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
        });
      } catch (e) {
        if (simulations > 0) throw new Error("a simulation was asked for before the refusal");
        throw e;
      }
    },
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

// The signer's screen on this treasury: the policy setters trust the rule they are handed, and a
// change that removes the last governance rule is flagged before anyone signs it.
const liveFacts = async () => ({
  rules: await readRules(),
  ledger: (await server.getLatestLedger()).sequence,
});
/** The real payout rule as the account returns it, with the name and signer list replaced by a made-up one. */
async function fabricatedRule(): Promise<{ real: xdr.ScVal; fake: xdr.ScVal; extra: number }> {
  const real = await readContract(server, network, sourceAccount, account, "get_context_rule", [
    u32(payoutId),
  ]);
  if (real.type !== "scvMap") throw new Error("the rule is not a struct");
  const entries = real.map ?? [];
  const signersEntry = entries.find((e) => e.key.type === "scvSymbol" && e.key.value === "signers");
  const realSigners = signersEntry?.val.type === "scvVec" ? (signersEntry.val.vec ?? []) : [];
  const extra = [1, 2, 3].map(() =>
    signerScVal(ed25519Signer(C.ed25519Verifier, Keypair.random().rawPublicKey())),
  );
  const fake = xdr.ScVal.scvMap(
    entries.map(
      (e) =>
        new xdr.ScMapEntry({
          key: e.key,
          val:
            e.key.type !== "scvSymbol"
              ? e.val
              : e.key.value === "name"
                ? xdrString("fabricated name")
                : e.key.value === "signers"
                  ? xdr.ScVal.scvVec([...realSigners, ...extra])
                  : e.key.value === "signer_ids"
                    ? xdr.ScVal.scvVec(
                        Array.from({ length: realSigners.length + extra.length }, (_, i) => u32(i)),
                      )
                    : e.val,
        }),
    ),
  );
  return { real, fake, extra: extra.length };
}
const simulateSetThreshold = async (threshold: number, rule: xdr.ScVal): Promise<string> => {
  const tx = new TransactionBuilder(await freshAccount(server, sourceAccount), {
    fee: "10000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: C.thresholdPolicy,
        function: "set_threshold",
        args: [u32(threshold), rule, address(account)],
      }),
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  return "error" in sim ? `refused: ${sim.error.slice(0, 80)}` : "accepted";
};
await observed(
  "the threshold policy's answer to a set_threshold above the real signer count is recorded, with the real rule and with a made-up rule of more signers",
  async () => {
    const { real, fake, extra } = await fabricatedRule();
    const live = (await readRules()).find((r) => r.id === payoutId) as RuleView;
    const above = live.signers.length + 1;
    const withReal = await simulateSetThreshold(above, real);
    const withFake = await simulateSetThreshold(above, fake);
    return `rule ${payoutId} has ${live.signers.length} signers; set_threshold(${above}) with the real rule: ${withReal}; with a made-up rule of ${live.signers.length + extra} signers named "fabricated name": ${withFake}`;
  },
);
await step(
  "the decode shows the account's own rule for a set_threshold that carries a made-up rule, and calls a threshold above the real signer count critical",
  async () => {
    const { fake } = await fabricatedRule();
    const live = (await readRules()).find((r) => r.id === payoutId) as RuleView;
    const above = live.signers.length + 1;
    const { proposal } = await draftSmartProposal(server, network, {
      account,
      call: {
        contract: C.thresholdPolicy,
        function: "set_threshold",
        args: [u32(above), fake, address(account)],
      },
      ruleIds: payoutId,
      sourceAccount,
    });
    const d = describeProposal(proposal, undefined, await liveFacts());
    const line = d.lines[0]?.text ?? "";
    if (!line.includes(`"${live.name}"`) || line.includes("fabricated name"))
      throw new Error(`the decode shows: ${line}`);
    const crit = d.warnings.find((w) => w.code === "threshold-above-signers");
    if (crit?.severity !== "critical") throw new Error("no critical warning for the threshold");
    if (!d.warnings.some((w) => w.code === "policy-rule-differs"))
      throw new Error("the made-up rule was not reported as different");
    return `${decodeEvidence(d.lines.map((l) => l.text))} | ${crit.message}`;
  },
);
await step(
  "every pinned shared contract and this treasury's batch contract run their pinned code on the chain",
  async () => {
    const hashes = await readWasmHashes(server, [
      ...PINNED_TESTNET_CONTRACTS.map((c) => c.address),
      batch,
    ]);
    const other = PINNED_TESTNET_CONTRACTS.filter((c) => hashes[c.address] !== c.wasmHash);
    if (other.length > 0)
      throw new Error(
        `not the pinned code: ${other.map((c) => `${c.name} runs ${hashes[c.address]}`).join(", ")}`,
      );
    if (!isKnownBatchWasm(hashes[batch] ?? ""))
      throw new Error(`the batch contract runs ${hashes[batch]}, which is not a pinned build`);
    return `${PINNED_TESTNET_CONTRACTS.length} shared contracts and the batch contract match their pins`;
  },
);
await step(
  "a proposal that removes the last governance rule is flagged as a critical lockout in the decode",
  async () => {
    const { proposal } = await draftSmartProposal(server, network, {
      account,
      call: { contract: account, function: "remove_context_rule", args: [u32(govId)] },
      ruleIds: govId,
      sourceAccount,
    });
    const d = describeProposal(proposal, undefined, await liveFacts());
    const lock = d.warnings.find((w) => w.code === "lockout");
    if (lock?.severity !== "critical")
      throw new Error("the removal of the governance rule was not flagged");
    return lock.message;
  },
);
await step(
  "removing the payout rule's spending limit names the policy by kind and address",
  async () => {
    const live = (await readRules()).find((r) => r.id === payoutId) as RuleView;
    const limitPolicy = live.policies.find((p) => p.kind === "spending-limit");
    if (limitPolicy?.policyId === undefined)
      throw new Error("the rules reader dropped the policy id");
    const { proposal } = await draftSmartProposal(server, network, {
      account,
      call: {
        contract: account,
        function: "remove_policy",
        args: [u32(payoutId), u32(limitPolicy.policyId)],
      },
      ruleIds: govId,
      sourceAccount,
    });
    const d = describeProposal(proposal, undefined, await liveFacts());
    const line = d.lines[0]?.text ?? "";
    if (!line.includes(`spending limit at ${C.spendingLimitPolicy}`))
      throw new Error(`the decode shows: ${line}`);
    if (!d.warnings.some((w) => w.code === "removes-spending-limit"))
      throw new Error("removing the limit was not flagged");
    return decodeEvidence(d.lines.map((l) => l.text));
  },
);
finish("safe treasury");
