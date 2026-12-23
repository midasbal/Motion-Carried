import {
  ArchivedEntryError,
  address,
  BATCH_WASM_HASHES,
  TESTNET_CONTRACTS as C,
  codeKey,
  createHorizon,
  type Dependency,
  type EntryHealth,
  listDependencies,
  loadClassicAccount,
  readContract,
  readEntries,
  TESTNET_READ_SOURCE,
  u32,
  waitForTransaction,
} from "@motion-carried/core";
import { Asset, Keypair, Networks, type rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  carried,
  carriedOk,
  type Json,
  keystoreAs,
  LIVE_PASSPHRASE,
  text,
} from "./carried-driver.js";
import { scratchDir } from "./scratch.js";
import {
  createAccounts,
  explorer,
  finish,
  funded,
  links,
  network,
  Skip,
  sendNative,
  server,
  setup,
  step,
  XLM,
} from "./support.js";

/**
 * Health, extend and restore, end to end through the real `carried` program on the test network:
 * a fresh smart treasury is read, extended and read again; the typed confirmation is checked; a
 * classic account is shown to have no rent; mainnet is read without a key; and an archived entry
 * is restored when one exists today.
 *
 * What is NOT done through `carried`: asking the faucet for the one funded key and creating the
 * plain classic account the health claim reads. Reads of the chain for assertions use the library.
 */
const scratch = scratchDir("health");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const horizon = createHorizon(network);
const as = keystoreAs(keys);
const sequenceOf = async (account: string): Promise<string> =>
  (await loadClassicAccount(horizon, account)).sequence;
const days = (n: number | undefined): string => (n === undefined ? "archived" : `${n.toFixed(1)}`);

/** The ledger keys a successful extension named, read from the transaction on the chain. */
async function extendedKeys(hash: string): Promise<string[]> {
  const got = await waitForTransaction(server, hash);
  if (got.status !== "SUCCESS") throw new Error(`transaction ${hash} is ${got.status}`);
  const raw = got.raw as rpc.Api.GetSuccessfulTransactionResponse;
  const tx = TransactionBuilder.fromXDR(raw.envelopeXdr.toXDR("base64"), network.passphrase);
  const env = ("innerTransaction" in tx ? tx.innerTransaction : tx).toEnvelope();
  if (env.type !== "envelopeTypeTx" || env.v1.tx.ext.type !== "sorobanData")
    throw new Error(`transaction ${hash} has no footprint`);
  return env.v1.tx.ext.sorobanData.resources.footprint.readOnly.map((k) => k.toXDR("base64"));
}

/** The locked token issuer the mainnet set examines (no one can sign for it); a constant here so this set does not import a script. */
const MAINNET_CLASSIC_ACCOUNT = "GDSTRSHXHGJ7ZIVRBXEYE5Q74XUVCUSEKEBR7UCHEUUEK72N7I7KJ6JH";
/** A public Soroban RPC for mainnet reads: the product has no default, a reader names one. */
const MAINNET_RPC = "https://mainnet.sorobanrpc.com";

const payer = await funded("creator");
const payerAddress = payer.publicKey();
let treasury = "";
let batch = "";

await setup("keystore keys: the funded payer and two more signers", async () => {
  await carriedOk(
    ["key", "import", "payer", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
    { stdin: [payer.secret(), PASS] },
  );
  for (const n of ["s2", "s3"]) {
    await carriedOk(["key", "new", n, "--passphrase-stdin", "--keys-dir", keys], { stdin: [PASS] });
  }
  return "3 keys in a throwaway keystore";
});

await setup(
  "create a fresh smart treasury with a batch contract (carried treasury create smart) and fund it with 5 XLM",
  async () => {
    const args = [
      "treasury",
      "create",
      "smart",
      "--name",
      "health check",
      "--signer",
      "payer",
      "--signer",
      "s2",
      "--signer",
      "s3",
      "--governance-threshold",
      "2",
      "--payout-threshold",
      "2",
      "--limit",
      "100",
      "--batch",
      "--no-extend",
      "--no-register",
      "--key",
      "payer",
      "--passphrase-stdin",
      "--same-passphrase",
      "--keys-dir",
      keys,
    ];
    const plan = await carried([...args, "--json"], { stdin: [PASS] });
    const code = /--expect (\S+)/.exec(text(plan))?.[1];
    if (plan.code !== 2 || !code) throw new Error(`no plan code: exit ${plan.code}`);
    const made = await carriedOk([...args, "--expect", code], { stdin: [PASS] });
    treasury = made.account as string;
    batch = (made.batchContract as string | null) ?? "";
    if (!made.complete) throw new Error("the treasury was not finished");
    // A funded treasury has a balance entry in the native asset, which has its own rent.
    const funding = await sendNative(payer, treasury, 5n * XLM);
    return `${treasury}${batch ? `, batch contract ${batch}` : ""}, funded with 5 XLM (${explorer(funding)})`;
  },
);

const healthOf = (subject: string, extra: string[] = []): Promise<Json> =>
  carriedOk(["health", subject, ...extra]);
const entriesOf = (j: Json): EntryHealth[] => j.entries as EntryHealth[];
const isOwn = (e: EntryHealth): boolean =>
  e.address === treasury || e.address === batch || e.role === "storage";

// ------------------------------------------------------------------ 1. health of a fresh treasury
let fresh: Json = {};
await step(
  "`carried health` on a fresh smart treasury lists its account, policies, verifier, batch contract and its balance entry in the native asset with their time to live and a verdict, and says which tokens it checked, prices before the entries",
  async () => {
    const t = await carried(["health", treasury]);
    if (t.code !== 0) throw new Error(`exit ${t.code}: ${text(t).slice(-300)}`);
    const first = t.stdout.split("\n")[0] ?? "";
    if (
      !/^(healthy for the \d+ entr|needs extending by \d{4}-\d{2}-\d{2}:|archived and needs restoring:)/.test(
        first,
      )
    ) {
      throw new Error(`the first line is not a verdict: ${first}`);
    }
    const prices = t.stdout.indexOf("Prices (from simulation");
    const table = t.stdout.indexOf("Entries (");
    if (prices < 0 || table < 0 || prices > table)
      throw new Error("the prices do not come before the entries");
    if (!/native asset contract \(XLM\)[^\n]*balance entry is in the list above/.test(t.stdout))
      throw new Error("the output does not say the native asset was checked");
    fresh = await healthOf(treasury);
    const es = entriesOf(fresh);
    const untimed = es.filter(
      (e) => typeof e.daysLeft !== "number" || !((e.liveUntil ?? 0) > (fresh.ledger as number)),
    );
    if (untimed.length > 0)
      throw new Error(`no time to live for ${untimed.map((e) => e.label).join(", ")}`);
    const has = (role: string, kind: string, who?: string): boolean =>
      es.some(
        (e) => e.role === role && e.kind === kind && (who === undefined || e.address === who),
      );
    if (!has("account", "contract-instance", treasury) || !has("account", "contract-code"))
      throw new Error("the treasury's own instance and code are not listed");
    if (
      !has("policy", "contract-instance", C.thresholdPolicy) ||
      !has("policy", "contract-instance", C.spendingLimitPolicy)
    )
      throw new Error("the policies are not listed");
    if (!has("verifier", "contract-instance", C.ed25519Verifier))
      throw new Error("the verifier is not listed");
    if (!batch || !has("batch", "contract-instance", batch) || !has("batch", "contract-code"))
      throw new Error("the batch contract is not listed");
    if (!has("token", "contract-instance", C.nativeAsset))
      throw new Error("the token is not listed");
    if (!es.some((e) => e.role === "storage")) throw new Error("no stored data is listed");
    const balance = es.find((e) => e.role === "balance");
    if (!balance || !/native asset contract \(XLM\) balance of the treasury/.test(balance.label))
      throw new Error("the treasury's balance entry in the native asset is not listed");
    const checked = (fresh.tokens as { label: string; held?: boolean }[]).find((t) =>
      /native asset contract \(XLM\)/.test(t.label),
    );
    if (checked?.held !== true)
      throw new Error("the native asset was not reported as checked and held");
    if (es.some((e) => e.state === "archived" || e.state === "missing"))
      throw new Error("a fresh treasury has an archived or missing entry");
    const own = es.filter(isOwn);
    const least = Math.min(...own.map((e) => e.daysLeft as number));
    const most = Math.max(...own.map((e) => e.daysLeft as number));
    return `${es.length} entries; verdict "${fresh.verdict.line}"; the treasury's own entries have ${days(least)} to ${days(most)} days left, the shared ones ${days(Math.min(...es.filter((e) => !isOwn(e)).map((e) => e.daysLeft as number)))} or more`;
  },
  { retry: "read-only" },
);

// ------------------------------------------------------------------ 2. extend
let horizonDays = 0;
await step(
  "`carried extend` to a horizon above what the treasury's own entries have extends only the entries below it, in at most two transactions, and `carried health` then shows the new horizon on the chain",
  async () => {
    const before = entriesOf(fresh);
    const ownLeast = Math.min(...before.filter(isOwn).map((e) => e.daysLeft as number));
    const ownMost = Math.max(...before.filter(isOwn).map((e) => e.daysLeft as number));
    horizonDays = Math.ceil(ownMost) + 30;
    const a = as("payer");
    const base = ["extend", treasury, "--days", String(horizonDays), ...a.args];
    const dry = await carriedOk(["extend", treasury, "--days", String(horizonDays), "--dry-run"]);
    const below = before.filter((e) => (e.daysLeft as number) < horizonDays);
    if ((dry.entries as unknown[]).length !== below.length)
      throw new Error(
        `the plan touches ${(dry.entries as unknown[]).length} entries, ${below.length} are below ${horizonDays} days`,
      );
    const ran = await carriedOk([...base, "--expect", dry.code as string], { stdin: a.stdin });
    const txs = ran.transactions as string[];
    if (txs.length !== dry.transactions)
      throw new Error(`${txs.length} transactions, the plan said ${dry.transactions}`);
    if (txs.length > 2) throw new Error(`${txs.length} transactions for ${below.length} entries`);
    const after = entriesOf(await healthOf(treasury, ["--days", String(horizonDays)]));
    const moved = below.filter((b) => {
      const n = after.find((e) => e.keyXdr === b.keyXdr);
      return (
        n !== undefined &&
        (n.liveUntil as number) > (b.liveUntil as number) &&
        (n.daysLeft as number) >= horizonDays - 0.1
      );
    });
    if (moved.length !== below.length)
      throw new Error(
        `${moved.length} of ${below.length} entries moved to ${horizonDays} days on the chain`,
      );
    const alone = before.filter((e) => (e.daysLeft as number) >= horizonDays);
    const touched = new Set((ran.entries as { keyXdr: string }[]).map((e) => e.keyXdr));
    const balanceKey = before.find((e) => e.role === "balance")?.keyXdr;
    if (balanceKey === undefined || !touched.has(balanceKey))
      throw new Error("the treasury's balance entry was not extended");
    if (alone.some((e) => touched.has(e.keyXdr)))
      throw new Error("an entry that already had the horizon was touched");
    const keys = (of: readonly string[]): string => [...new Set(of)].sort().join();
    const onChain = keys((await Promise.all(txs.map(extendedKeys))).flat());
    const wanted = keys(below.map((e) => e.keyXdr));
    if (onChain !== wanted)
      throw new Error("the transactions name other entries than the ones below the horizon");
    const shown = await healthOf(treasury, ["--days", String(horizonDays)]);
    return `the fresh treasury's own entries had ${ownLeast.toFixed(1)} to ${ownMost.toFixed(1)} days left, so the horizon was ${horizonDays}; ${below.length} entries below it extended in ${txs.length} transaction${txs.length === 1 ? "" : "s"} (${links(txs)}); the network charged ${ran.feeCharged} stroops (the plan said ${dry.total}); ${alone.length} shared entries left alone; health now: "${shown.verdict.line}"`;
  },
);

// ------------------------------------------------------------------ 3. typed confirmation
await step(
  "`carried extend` without --expect and without a terminal exits 2 and sends nothing, and --yes is refused",
  async () => {
    const before = await sequenceOf(payerAddress);
    const a = as("payer");
    const bare = await carried(["extend", treasury, "--days", "120", ...a.args], {
      stdin: a.stdin,
    });
    if (
      bare.code !== 2 ||
      !/There is no terminal to confirm on\. Add --expect [0-9a-f]{8}/.test(text(bare))
    )
      throw new Error(`exit ${bare.code}: ${text(bare).slice(-200)}`);
    if (!/Price: /.test(bare.stderr)) throw new Error("the price was not shown before the refusal");
    const yes = await carried(["extend", treasury, "--days", "120", "--yes", ...a.args], {
      stdin: a.stdin,
    });
    if (yes.code !== 2 || !/--yes is not accepted/.test(text(yes)))
      throw new Error(`--yes: exit ${yes.code}: ${text(yes).slice(-200)}`);
    if ((await sequenceOf(payerAddress)) !== before)
      throw new Error("the payer's sequence moved: something was sent");
    return `both runs exited 2 with the price shown, and the payer's sequence stayed at ${before}`;
  },
);

// ------------------------------------------------------------------ 4. classic
let classic = "";
await setup("a plain classic account to read (made by the funded key)", async () => {
  const kp = Keypair.random();
  const hash = await createAccounts(payer, [kp]);
  classic = kp.publicKey();
  return `${classic} ${explorer(hash)}`;
});
await step(
  "`carried health` on a classic account says it has no rent and shows its reserve and subentries instead",
  async () => {
    const t = await carried(["health", classic]);
    if (t.code !== 0) throw new Error(`exit ${t.code}: ${text(t).slice(-200)}`);
    if (!/A classic account has no rent: nothing to extend or restore/.test(t.stdout))
      throw new Error("it does not say there is no rent");
    if (!/^healthy: a classic account has no rent/.test(t.stdout))
      throw new Error(`verdict: ${t.stdout.split("\n")[0]}`);
    if (!/Reserve \(one unit is/.test(t.stdout) || !/Subentries: \d+ in all/.test(t.stdout))
      throw new Error("the reserve and subentries are not shown");
    const j = await healthOf(classic);
    if (j.kind !== "classic" || j.minimumBalance !== "10000000" || j.baseReserve !== "5000000")
      throw new Error(`reserve ${j.baseReserve}, minimum ${j.minimumBalance}`);
    return `no rent; base reserve ${j.baseReserve} stroops, minimum balance ${j.minimumBalance}, spendable ${j.spendable}, subentries ${j.subentries.total}`;
  },
  { retry: "read-only" },
);

// ------------------------------------------------------------------ 5. restore
interface Candidate {
  readonly name: string;
  readonly args: string[];
  readonly deps: Dependency[];
}
const LEGACY_ACCOUNT_WASM = [
  "1b5f4534a76322da2ad7c745f6900857a6802b0ca79850c35a03561df997785a",
  "203e2970d9fed24fb5fca2e0aeebb3c1e4648b76dd6601567178e6474c9fec6f",
  "886bcd312f3cf973a8a037479ebf9febe57139e63f109947acce20bd835f3a76",
  "6281ecdb2805f07891e261190609dc3768660a9eda4c6d7cf5518d4545ef7646",
];
const codeCandidate = (name: string, hash: string): Candidate => {
  const dep: Dependency = {
    label: name,
    role: "storage",
    kind: "contract-code",
    codeHash: hash,
    keyXdr: codeKey(hash).toXDR("base64"),
  };
  return { name, args: ["--ledger-key", dep.keyXdr], deps: [dep] };
};
let archivedRead = "";
await step(
  "`carried restore` restores the first archived entry among the weighted policy and the legacy code hashes, and a re-read shows it live again; with none archived the claim is skipped, never passed",
  async () => {
    const weighted = await listDependencies(server, network, C.weightedThresholdPolicy);
    const candidates: Candidate[] = [
      {
        name: "the weighted threshold policy",
        args: [C.weightedThresholdPolicy],
        deps: [...weighted.dependencies],
      },
      ...LEGACY_ACCOUNT_WASM.map((h, i) => codeCandidate(`legacy account code ${i + 1}`, h)),
      ...BATCH_WASM_HASHES.map((h) => codeCandidate("batch contract code", h)),
    ];
    const states: string[] = [];
    let chosen: { c: Candidate; archived: EntryHealth[] } | undefined;
    for (const c of candidates) {
      const read = await readEntries(server, network, c.deps);
      const archived = read.entries.filter((e) => e.state === "archived");
      const least = Math.min(
        ...read.entries.filter((e) => e.daysLeft !== undefined).map((e) => e.daysLeft as number),
      );
      states.push(
        `${c.name}: ${archived.length > 0 ? `${archived.length} archived` : `live, ${days(least)} days left`}`,
      );
      if (!chosen && archived.length > 0) chosen = { c, archived };
    }
    if (!chosen)
      throw new Skip(`nothing archived to restore today. Candidates: ${states.join("; ")}`);
    // Before restoring, the typed error a read gives on an archived contract (the claim after it reports it).
    if (chosen.c.args[0] === C.weightedThresholdPolicy) {
      try {
        await readContract(
          server,
          network,
          TESTNET_READ_SOURCE,
          C.weightedThresholdPolicy,
          "get_threshold",
          [u32(1), address(treasury)],
        );
        archivedRead = "the read succeeded although an entry is archived";
      } catch (e) {
        archivedRead =
          e instanceof ArchivedEntryError &&
          e.message.includes(`carried restore ${C.weightedThresholdPolicy}`) &&
          e.message.includes(C.weightedThresholdPolicy)
            ? `the read raised ArchivedEntryError naming the entry and the command: ${e.message.slice(0, 400)}`
            : `unexpected error: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    const a = as("payer");
    const dry = await carriedOk(["restore", ...chosen.c.args, "--dry-run"]);
    const ran = await carriedOk(
      ["restore", ...chosen.c.args, ...a.args, "--expect", dry.code as string],
      { stdin: a.stdin },
    );
    if (!ran.restored) throw new Error("the command did not restore");
    const read = await readEntries(server, network, chosen.c.deps);
    const dead = read.entries.filter((e) => e.state === "archived" || e.state === "missing");
    if (dead.length > 0)
      throw new Error(`${dead.length} entries are still not live after the restore`);
    return `${chosen.c.name}: ${chosen.archived.length} archived entries restored (${links(ran.transactions as string[])}); price shown ${dry.total} stroops, charged ${ran.feeCharged}; live again with ${days(ran.daysAfter)} days left`;
  },
);

await step(
  "`carried restore` on a healthy treasury says nothing is archived and sends nothing: no key, and the payer's sequence is unchanged",
  async () => {
    const before = await sequenceOf(payerAddress);
    const listed = await listDependencies(server, network, treasury);
    const read = await readEntries(server, network, [...listed.dependencies]);
    if (read.entries.some((e) => e.state === "archived"))
      throw new Error("an entry of this treasury is archived");
    const said = await carried(["restore", treasury]);
    if (said.code !== 0 || !/Nothing is archived[^\n]*Nothing was sent\./.test(said.stdout))
      throw new Error(`exit ${said.code}: ${text(said).slice(-300)}`);
    const r = await carriedOk(["restore", treasury]);
    if (r.restored !== false || r.archived !== 0)
      throw new Error(`restored ${r.restored}, archived ${r.archived}`);
    if ((await sequenceOf(payerAddress)) !== before) throw new Error("the payer's sequence moved");
    return `nothing archived among ${r.entries} entries; no key given; the payer's sequence stayed at ${before}`;
  },
);

// ------------------------------------------------------------------ 6. mainnet, read only
await step(
  "`carried health` on mainnet is read only: a real contract's entries are read and a real classic account shows no rent, with no key given, and extend on mainnet is refused by carried",
  async () => {
    const nativeSac = Asset.native().contractId(Networks.PUBLIC);
    const none = scratch.path("no-keys");
    const env = { CARRIED_KEYS_DIR: none };
    const sac = await carried(
      ["health", nativeSac, "--network", "mainnet", "--rpc", MAINNET_RPC, "--json"],
      { env },
    );
    if (sac.code !== 0) throw new Error(`contract: exit ${sac.code}: ${text(sac).slice(-300)}`);
    const es = entriesOf(sac.json);
    if (es.length < 1 || es.some((e) => e.liveUntil === undefined && e.state !== "archived"))
      throw new Error(`${es.length} entries read`);
    if (
      !/^(healthy for the |needs extending by|archived and needs restoring:)/.test(
        sac.json.verdict.line,
      )
    )
      throw new Error(`verdict: ${sac.json.verdict.line}`);
    const cl = await carried(["health", MAINNET_CLASSIC_ACCOUNT, "--network", "mainnet"], { env });
    if (
      cl.code !== 0 ||
      !/A classic account has no rent/.test(cl.stdout) ||
      !/Minimum balance/.test(cl.stdout)
    )
      throw new Error(`classic: exit ${cl.code}: ${text(cl).slice(-300)}`);
    const ext = await carried(
      ["extend", nativeSac, "--network", "mainnet", "--rpc", MAINNET_RPC, "--dry-run"],
      { env },
    );
    if (ext.code === 0 || !/Signing and submitting are disabled on mainnet/.test(text(ext)))
      throw new Error(`extend on mainnet: exit ${ext.code}: ${text(ext).slice(-200)}`);
    return `the native asset contract ${nativeSac.slice(0, 8)}...: ${es.length} entry read, "${sac.json.verdict.line}"; the locked classic issuer ${MAINNET_CLASSIC_ACCOUNT.slice(0, 8)}...: "${cl.stdout.split("\n")[0]}"; extend on mainnet refused`;
  },
  { retry: "read-only" },
);

// ------------------------------------------------------------------ 7. the typed error for an archived entry
await step(
  "a read of a contract whose entry is archived gives a typed error that names the entry and the restore command",
  async () => {
    if (archivedRead === "") {
      throw new Skip(
        "no archived contract instance exists today to read, so the live check cannot run; the error text, the entries and the command are covered by the unit tests in rent.test",
      );
    }
    if (!archivedRead.startsWith("the read raised ArchivedEntryError"))
      throw new Error(archivedRead);
    return archivedRead;
  },
);

scratch.remove();
finish("health, extend and restore");
