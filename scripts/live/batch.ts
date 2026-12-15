import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type Approval,
  address,
  TESTNET_CONTRACTS as C,
  createHorizon,
  deployContract,
  deploySmartAccount,
  draftSmartProposal,
  type ExecutionRefused,
  ed25519Signer,
  i128,
  loadClassicAccount,
  policiesMap,
  prepareExecution,
  type SignerRef,
  scStruct,
  signEd25519,
  signerScVal,
  spendingLimitParams,
  submitExecution,
  sym,
  thresholdParams,
  uploadWasm,
  vec,
  voidVal,
} from "@motion-carried/core";
import {
  Account,
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  explorer,
  finish,
  funded,
  network,
  sendNative,
  server,
  step,
  submitClassic,
  XLM,
} from "./support.js";

/**
 * Batch payouts: a stateless batch contract paying many recipients, measured through a
 * real smart account with threshold-only and threshold-plus-spending-limit rules.
 */
const wasmPath = fileURLToPath(
  new URL(
    "../../../contracts/target/wasm32v1-none/release/motion_carried_batch.wasm",
    import.meta.url,
  ),
);
const SIZES = [1, 5, 8, 10, 11, 12, 13, 15, 16, 20];
const PAYEE_AMOUNT = XLM / 2n;

const funder = await funded();
const signers = [Keypair.random(), Keypair.random(), Keypair.random()];
const refs: SignerRef[] = signers.map((k) => ed25519Signer(C.ed25519Verifier, k.rawPublicKey()));

let account = "";
let batch = "";
await step("deploy the treasury account (2-of-3, threshold on the Default rule)", async () => {
  const d = await deploySmartAccount(server, network, funder, {
    wasmHash: C.accountWasmHash,
    signers: refs,
    policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
  });
  account = d.account;
  return `${account} ${explorer(d.outcome.hash)}`;
});
await step("fund the account with 3000 XLM", async () =>
  explorer(await sendNative(funder, account, 3000n * XLM)),
);

await step("upload and deploy the batch contract (no constructor, no admin)", async () => {
  const wasm = readFileSync(wasmPath);
  const up = await uploadWasm(server, network, funder, wasm);
  const dep = await deployContract(server, network, funder, up.wasmHash);
  batch = dep.contract;
  return `${batch} wasm ${up.wasmHash.slice(0, 16)} (${wasm.length} bytes) ${explorer(dep.outcome.hash)}`;
});

const sign2 = (p: Parameters<typeof signEd25519>[0]): Approval[] => [
  signEd25519(p, signers[0] as Keypair, C.ed25519Verifier),
  signEd25519(p, signers[1] as Keypair, C.ed25519Verifier),
];

/** Self-authorized rule creation, signed by two signers under the Default rule. */
async function addRule(
  name: string,
  policies: { policy: string; params: xdr.ScVal }[],
): Promise<number> {
  const args = [
    vec([sym("CallContract"), address(C.nativeAsset)]),
    xdr.ScVal.scvString(name),
    voidVal(),
    vec(refs.map(signerScVal)),
    policiesMap(policies),
  ];
  const { proposal } = await draftSmartProposal(server, network, {
    account,
    call: { contract: account, function: "add_context_rule", args },
    ruleIds: 0,
    sourceAccount: funder.publicKey(),
  });
  const ready = await prepareExecution(server, proposal, sign2(proposal), {
    payer: funder.publicKey(),
  });
  const out = await submitExecution(server, ready, funder);
  if (out.status !== "SUCCESS") throw new Error(`rule creation failed ${out.hash}`);
  const rv = out.returnValue;
  const entry =
    rv?.type === "scvMap"
      ? rv.map?.find(
          (kv) => kv.key.type === "scvSymbol" && Buffer.from(kv.key.sym.bytes).toString() === "id",
        )
      : undefined;
  if (entry?.val.type !== "scvU32") throw new Error("the rule creation returned no id");
  console.log(`     ${name}: rule id ${entry.val.u32} ${explorer(out.hash)}`);
  return entry.val.u32;
}

let limitRule = 0;
let plainRule = 0;
await step(
  "add rule A (token transfers: threshold 2 plus spending limit 1000 XLM per day)",
  async () => {
    limitRule = await addRule("payouts limited", [
      { policy: C.thresholdPolicy, params: thresholdParams(2) },
      { policy: C.spendingLimitPolicy, params: spendingLimitParams(1000n * XLM, 17_280) },
    ]);
    return `id ${limitRule}`;
  },
);
await step("add rule B (token transfers: threshold 2 only)", async () => {
  plainRule = await addRule("payouts plain", [
    { policy: C.thresholdPolicy, params: thresholdParams(2) },
  ]);
  return `id ${plainRule}`;
});

// Recipients: 20 existing G accounts, then M and W variants of existing addresses.
const horizon = createHorizon(network);
const gs = Array.from({ length: 20 }, () => Keypair.random());
const gAt = (i: number): Keypair => gs[i % gs.length] as Keypair;
await step("create 20 recipient accounts in one classic transaction", async () => {
  const info = await loadClassicAccount(horizon, funder.publicKey());
  const b = new TransactionBuilder(new Account(funder.publicKey(), info.sequence), {
    fee: "10000",
    networkPassphrase: network.passphrase,
  });
  for (const g of gs)
    b.addOperation(Operation.createAccount({ destination: g.publicKey(), startingBalance: "2" }));
  const tx = b.setTimeout(120).build();
  tx.sign(funder);
  return explorer((await submitClassic(horizon, tx)).hash);
});

const muxId = (id: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(id);
  return b;
};
const m = Address.fromString(
  StrKey.encodeMed25519PublicKey(Buffer.concat([gs[0]?.rawPublicKey() as Buffer, muxId(4242n)])),
);
const w = Address.fromString(
  StrKey.encodeMuxedContract(Buffer.concat([StrKey.decodeContract(batch), muxId(77n)])),
);
const c = Address.fromString(batch);
const recipientVals = (n: number): xdr.ScVal[] =>
  Array.from({ length: n }, (_, i) => {
    if (i === 0) return m.toScVal(); // M: muxed account
    if (i === 1) return w.toScVal(); // W: muxed contract
    if (i === 2) return c.toScVal(); // C: contract
    return address(gAt(i).publicKey()); // G (reused past 20, which does not change the cost model)
  });
console.log(
  `     recipients include M ${m.toString().slice(0, 12)}..., W ${w.toString().slice(0, 12)}..., C ${c.toString().slice(0, 12)}...`,
);

const payments = (n: number, amount = PAYEE_AMOUNT): xdr.ScVal =>
  vec(recipientVals(n).map((to) => scStruct({ to, amount: i128(amount) })));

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
  label: string,
  rule: number,
  n: number,
  submit: boolean,
  amount = PAYEE_AMOUNT,
  retry = true,
): Promise<Row> {
  const row: Row = { rule: label, n, ok: false };
  try {
    const { proposal } = await draftSmartProposal(server, network, {
      account,
      call: {
        contract: batch,
        function: "batch_transfer",
        args: [address(C.nativeAsset), address(account), payments(n, amount)],
      },
      ruleIds: [0, ...Array<number>(n).fill(rule)],
      sourceAccount: funder.publicKey(),
    });
    const ready = await prepareExecution(server, proposal, sign2(proposal), {
      payer: funder.publicKey(),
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
  } catch (e) {
    const err = e as ExecutionRefused;
    if (/fetch failed/.test(err.message) && retry)
      return measure(label, rule, n, submit, amount, false);
    const where = err.detail ? "" : ` @ ${String(err.stack).split("\n")[1]?.trim()}`;
    row.why = `${err.message}${err.detail ? ` | ${err.detail}` : where}`.slice(0, 400);
  }
  rows.push(row);
  console.log(
    `     ${label} N=${n}: ${row.ok ? `ok instr ${row.instructions} entries ${row.readEntries}/${row.writeEntries} writeBytes ${row.writeBytes} events ${row.eventBytes}${row.chainEventBytes !== undefined ? ` (chain ${row.chainEventBytes})` : ""} fee ${row.fee}${row.tx ? ` ${explorer(row.tx)}` : ""}` : `FAILED ${row.why}`}`,
  );
  return row;
}

await step("measurement sweep (simulation of the exact signed transaction)", async () => {
  for (const [label, rule] of [
    ["A limit", limitRule],
    ["B plain", plainRule],
  ] as const) {
    for (const n of SIZES) await measure(label, rule, n, false);
  }
  return `${rows.length} measurements`;
});

await step("on chain: N=5 with each rule, and the largest passing N for each", async () => {
  const hashes: string[] = [];
  for (const [label, rule] of [
    ["A limit", limitRule],
    ["B plain", plainRule],
  ] as const) {
    const passing = rows.filter((r) => r.rule === label && r.ok).map((r) => r.n);
    const targets = [...new Set([5, Math.max(...passing)])];
    for (const n of targets) {
      const r = await measure(label, rule, n, true);
      if (!r.ok) throw new Error(`${label} N=${n} did not succeed: ${r.why}`);
      hashes.push(`${label} N=${n} ${explorer(r.tx ?? "")}`);
    }
  }
  return hashes.join("; ");
});

await step(
  "an over-limit payment in the middle of a batch is refused by the spending limit (3221)",
  async () => {
    const r = await measure("A limit over", limitRule, 3, false, 400n * XLM);
    if (r.ok) throw new Error("the over-limit batch was accepted");
    if (!/spending limit/i.test(r.why ?? ""))
      throw new Error(`refused for another reason: ${r.why}`);
    return r.why?.slice(0, 160) ?? "";
  },
);

await step("an empty batch and an oversized batch are refused by the contract", async () => {
  const outcomes: string[] = [];
  for (const n of [0, 51]) {
    const r = await measure("A limit edge", limitRule, n, false);
    outcomes.push(`N=${n}: ${r.ok ? "accepted" : "refused"}`);
    if (r.ok) throw new Error(`N=${n} was accepted`);
  }
  return outcomes.join(", ");
});

console.log("\nTABLE");
console.log(
  "| rule | N | instructions | footprint (read/write entries) | write bytes | event bytes | resource fee (stroops) | result |",
);
console.log("|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  console.log(
    `| ${r.rule} | ${r.n} | ${r.instructions ?? "-"} | ${r.ok ? `${r.readEntries}/${r.writeEntries}` : "-"} | ${r.writeBytes ?? "-"} | ${r.eventBytes ?? "-"} | ${r.fee ?? "-"} | ${r.ok ? `ok${r.tx ? ` ${r.tx}` : ""}` : `fails: ${r.why?.slice(0, 140)}`} |`,
  );
}
finish("batch payouts");
