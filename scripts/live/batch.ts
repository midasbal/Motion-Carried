import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  address,
  batchRuleIds,
  batchTransferCall,
  TESTNET_CONTRACTS as C,
  deployContract,
  draftBatchPayout,
  draftSmartProposal,
  type ExecutionRefused,
  ed25519Signer,
  type PayoutLine,
  prepareExecution,
  type RuleView,
  readAccountRules,
  setupSafeTreasury,
  submitExecution,
  TESTNET_POLICIES,
  uploadWasm,
  vec,
} from "@motion-carried/core";
import { Keypair, StrKey, type xdr } from "@stellar/stellar-sdk";
import { withRetry } from "./checks.js";
import {
  createAccounts,
  ed25519Approver,
  explorer,
  finish,
  funded,
  network,
  observed,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * Batch payouts: a stateless batch contract paying many recipients, measured through
 * real smart accounts built from the safe template (no Default rule): one with a
 * spending limit on the token rule, one with the threshold only.
 */
/** The built contract, or the copy kept in the repository for a clone that has no Rust toolchain. */
const wasmPath = [
  "../../../contracts/target/wasm32v1-none/release/motion_carried_batch.wasm",
  "../../../contracts/artifacts/motion_carried_batch.wasm",
]
  .map((p) => fileURLToPath(new URL(p, import.meta.url)))
  .find((p) => existsSync(p)) as string;
const SIZES = [1, 5, 8, 10, 11, 12, 13, 15, 16];
const PAYEE_AMOUNT = XLM / 2n;

const funder = await funded("large");
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const signers = keys.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey()));
const approve2 = ed25519Approver(keys, C.ed25519Verifier, 2);
const approve3 = ed25519Approver(keys, C.ed25519Verifier, 3);
const sourceAccount = funder.publicKey();

let batch = "";
await setup("upload and deploy the batch contract (no constructor, no admin)", async () => {
  const wasm = readFileSync(wasmPath);
  const up = await uploadWasm(server, network, funder, wasm);
  const dep = await deployContract(server, network, funder, up.wasmHash);
  batch = dep.contract;
  return `${batch} wasm ${up.wasmHash.slice(0, 16)} (${wasm.length} bytes) ${explorer(dep.outcome.hash)}`;
});

interface Treasury {
  readonly label: string;
  account: string;
  batchRule: number;
  payoutRule: number;
}
const treasuries: Treasury[] = [
  { label: "A limit", account: "", batchRule: 0, payoutRule: 0 },
  { label: "B plain", account: "", batchRule: 0, payoutRule: 0 },
];
for (const t of treasuries) {
  await setup(
    `set up treasury ${t.label} from the safe template and fund it with ${t.label === "A limit" ? 1250 : 300} XLM`,
    async () => {
      const r = await setupSafeTreasury(server, network, {
        template: {
          signers,
          tokens: [
            {
              contract: C.nativeAsset,
              label: "XLM",
              limit: t.label === "A limit" ? 1000n * XLM : null,
            },
          ],
          batchContract: batch,
        },
        deployer: funder,
        approve: approve3,
      });
      t.account = r.account;
      const rules: RuleView[] = await readAccountRules(
        server,
        network,
        TESTNET_POLICIES,
        t.account,
        sourceAccount,
      );
      t.batchRule = (rules.find((x) => x.name === "batch") as RuleView).id;
      t.payoutRule = (rules.find((x) => x.name === "payout XLM") as RuleView).id;
      const fundTx = await sendNative(
        funder,
        t.account,
        (t.label === "A limit" ? 1250n : 300n) * XLM,
      );
      return `${t.account} rules: batch ${t.batchRule}, payout ${t.payoutRule}, no Default; funded ${explorer(fundTx)}`;
    },
  );
}
if (treasuries.some((t) => !t.account)) finish("batch payouts");

// Recipients: existing accounts, plus an M address over one of them and a W address over a contract that is not ours.
const gs = Array.from({ length: 20 }, () => Keypair.random());
await setup("create 20 recipient accounts in one classic transaction", async () =>
  explorer(await createAccounts(funder, gs)),
);
const muxId = (id: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(id);
  return b;
};
const m = StrKey.encodeMed25519PublicKey(
  Buffer.concat([gs[0]?.rawPublicKey() as Buffer, muxId(4242n)]),
);
const w = StrKey.encodeMuxedContract(
  Buffer.concat([StrKey.decodeContract(C.ed25519Verifier), muxId(77n)]),
);
const lines = (n: number, amount: bigint = PAYEE_AMOUNT): PayoutLine[] =>
  Array.from({ length: n }, (_, i) => ({
    to:
      i === 0
        ? m
        : i === 1
          ? w
          : i === 2
            ? C.ed25519Verifier
            : (gs[i % gs.length] as Keypair).publicKey(),
    amount,
  }));
console.log("     recipients include an M, a W and a C address (a contract that is not ours)");

interface Row {
  rule: string;
  n: number;
  ok: boolean;
  instructions?: number;
  readEntries?: number;
  writeEntries?: number;
  writeBytes?: number;
  eventBytes?: number;
  chainEventBytes?: number;
  fee?: string;
  why?: string;
  tx?: string;
}
const rows: Row[] = [];

async function measure(
  t: Treasury,
  n: number,
  submit: boolean,
  amount: bigint = PAYEE_AMOUNT,
): Promise<Row> {
  const row: Row = { rule: t.label, n, ok: false };
  try {
    // A measurement that submits is never run twice (it would pay twice); a simulation may be asked again.
    const attempt = async (): Promise<void> => {
      const { proposal } = await draftBatchPayout(server, network, {
        account: t.account,
        token: C.nativeAsset,
        batch,
        lines: lines(n, amount),
        batchRuleId: t.batchRule,
        payoutRuleId: t.payoutRule,
        sourceAccount,
      });
      const ready = await prepareExecution(server, proposal, await approve2(proposal), {
        payer: sourceAccount,
      });
      Object.assign(row, {
        ok: true,
        instructions: ready.cost.instructions,
        readEntries: ready.cost.readEntries,
        writeEntries: ready.cost.writeEntries,
        writeBytes: ready.cost.writeBytes,
        eventBytes: ready.cost.eventBytes,
        fee: ready.minResourceFee,
      });
      if (submit) {
        const out = await submitExecution(server, ready, funder);
        row.tx = out.hash;
        const chain = await server.getTransaction(out.hash);
        const flat = "events" in chain ? (chain.events?.contractEventsXdr ?? []).flat() : [];
        row.chainEventBytes = flat.reduce(
          (sum: number, ev: xdr.ContractEvent) => sum + ev.toXDR().length,
          0,
        );
        if (out.status !== "SUCCESS") {
          row.ok = false;
          row.why = `submitted but failed on chain (${out.hash})`;
        }
      }
    };
    if (submit) await attempt();
    else await withRetry(attempt);
  } catch (e) {
    const err = e as ExecutionRefused;
    row.why = `${err.message}${err.detail ? ` | ${err.detail}` : ""}`.slice(0, 400);
  }
  rows.push(row);
  console.log(
    `     ${t.label} N=${n}: ${row.ok ? `ok instr ${row.instructions} entries ${row.readEntries}/${row.writeEntries} writeBytes ${row.writeBytes} events ${row.eventBytes}${row.chainEventBytes !== undefined ? ` (chain ${row.chainEventBytes})` : ""} fee ${row.fee}${row.tx ? ` ${explorer(row.tx)}` : ""}` : `FAILED ${row.why}`}`,
  );
  return row;
}

await observed("measurement sweep (simulation of the exact signed transaction)", async () => {
  for (const t of treasuries) for (const n of SIZES) await measure(t, n, false);
  return `${rows.length} measurements`;
});

await step("on chain: N=5 with each treasury, and the largest passing N for each", async () => {
  const hashes: string[] = [];
  for (const t of treasuries) {
    const passing = rows.filter((r) => r.rule === t.label && r.ok).map((r) => r.n);
    for (const n of [...new Set([5, Math.max(...passing)])]) {
      const r = await measure(t, n, true);
      if (!r.ok) throw new Error(`${t.label} N=${n} did not succeed: ${r.why}`);
      hashes.push(`${t.label} N=${n} ${explorer(r.tx ?? "")}`);
    }
  }
  return hashes.join("; ");
});

await step(
  "an over-limit batch is refused by the spending limit (3 x 400 XLM against 1000 XLM)",
  async () => {
    const t = treasuries[0] as Treasury;
    const r = await measure(t, 3, false, 400n * XLM);
    if (r.ok) throw new Error("the over-limit batch was accepted");
    if (!/would exceed the spending limit/.test(r.why ?? ""))
      throw new Error(`refused for another reason: ${r.why}`);
    return r.why?.slice(0, 120) ?? "";
  },
);

await step("an empty batch and an oversized batch are refused by the contract", async () => {
  const t = treasuries[0] as Treasury;
  const outcomes: string[] = [];
  // The library will not build an empty batch, so that call is written out by hand: the contract has to say no.
  const empty = {
    contract: batch,
    function: "batch_transfer",
    args: [address(C.nativeAsset), address(t.account), vec([])],
  };
  const cases = [
    { n: 0, call: empty, said: "The batch has no payments." },
    {
      n: 51,
      call: batchTransferCall(batch, C.nativeAsset, t.account, lines(51)),
      said: "The batch has more payments than one call may carry (50).",
    },
  ];
  for (const { n, call, said } of cases) {
    try {
      const { proposal } = await draftSmartProposal(server, network, {
        account: t.account,
        call,
        ruleIds: batchRuleIds(t.batchRule, t.payoutRule, n),
        sourceAccount,
        batchContracts: [batch],
      });
      await prepareExecution(server, proposal, await approve2(proposal), { payer: sourceAccount });
      throw new Error(`N=${n} was accepted`);
    } catch (e) {
      const text = (e as Error).message;
      if (!text.includes(said)) throw new Error(`N=${n}, refused for another reason: ${text}`);
      outcomes.push(`N=${n}: refused (${said})`);
    }
  }
  return outcomes.join(", ");
});

console.log("\nTABLE");
console.log(
  "| treasury | N | instructions | footprint (read/write entries) | write bytes | event bytes | resource fee (stroops) | result |",
);
console.log("|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  console.log(
    `| ${r.rule} | ${r.n} | ${r.instructions ?? "-"} | ${r.ok ? `${r.readEntries}/${r.writeEntries}` : "-"} | ${r.writeBytes ?? "-"} | ${r.eventBytes ?? "-"} | ${r.fee ?? "-"} | ${r.ok ? `ok${r.tx ? ` ${r.tx}` : ""}` : `fails: ${r.why?.slice(0, 100)}`} |`,
  );
}
finish("batch payouts");
