import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { newFundedKeypair } from "@motion-carried/core";
import { beginSet, claimResults, record, report, setupResults } from "./claims.js";
import { planCount, planFor, planTotal } from "./plan.js";
import { faucetCallsAfterPrefund, mode, network, prefund, ScriptEnded } from "./support.js";

/**
 * `npm run demo`: every live check in this repository as one run on the Stellar test network, from
 * a fresh clone, ending in one table of claims, each PASS, FAIL, OBSERVED or SKIP with its evidence, and an exit
 * status that is 0 only if no claim failed and no setup step broke.
 *
 * Funding: one faucet call makes a root account. Every other account is created from it, in as
 * few transactions as it takes, before the checks start (the plan is plan.ts: what the chosen sets
 * ask for, under the faucet's grant); a check that needs more than was planned, or an account the
 * network would not create, falls back to the faucet and the run says so. The root key is held in memory for this run and never written or
 * printed, so a run that stops partway cannot be continued, but any part can be run again with
 * --only or --from, which makes a fresh root. The printed root address shows what was left.
 *
 * Options: --list, --only a,b (just these sets), --from NAME (this set and every one after it).
 */
const repo = fileURLToPath(new URL("../../..", import.meta.url));

interface SetSpec {
  readonly name: string;
  readonly title: string;
  /** Needs a built Rust contract or a browser the run does not assume. */
  readonly module: string;
}

const SETS: readonly SetSpec[] = [
  { name: "transfers", title: "classic and smart transfers", module: "./transfers.js" },
  { name: "mixed", title: "mixed signer types", module: "./mixed-signers.js" },
  { name: "safe", title: "the safe treasury template", module: "./safe-treasury.js" },
  { name: "wallet", title: "wallet signing", module: "./wallet-signing.js" },
  { name: "proposals", title: "smart proposals", module: "./proposals.js" },
  { name: "proposals-classic", title: "classic proposals", module: "./proposals-classic.js" },
  { name: "classic-delegate", title: "classic delegate", module: "./classic-delegate.js" },
  { name: "hardening", title: "hardening checks", module: "./hardening.js" },
  { name: "batch", title: "batch payouts", module: "./batch.js" },
  { name: "pool", title: "the signature pool", module: "./pool.js" },
  { name: "cli", title: "the command line", module: "./cli.js" },
  { name: "payouts", title: "payout composer and preflight", module: "./payouts.js" },
  { name: "books", title: "books and audit packs", module: "./books.js" },
  { name: "artifacts", title: "contract artifacts", module: "./artifacts.js" },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
}

if (process.argv.includes("--list")) {
  console.log(SETS.map((s) => `${s.name.padEnd(18)} ${s.title}`).join("\n"));
  process.exit(0);
}
const only = arg("only")?.split(",");
const unknown = (only ?? []).filter((n) => !SETS.some((s) => s.name === n));
if (unknown.length > 0) {
  console.error(
    `No set named ${unknown.join(", ")}. The sets are: ${SETS.map((s) => s.name).join(", ")}.`,
  );
  process.exit(2);
}
const from = arg("from");
const startAt = from ? SETS.findIndex((s) => s.name === from) : 0;
if (from && startAt < 0) {
  console.error(`No set named ${from}. The sets are: ${SETS.map((s) => s.name).join(", ")}.`);
  process.exit(2);
}
const chosen = SETS.slice(startAt).filter((s) => !only || only.includes(s.name));
if (chosen.length === 0) {
  console.error("Nothing to run. Run with --list.");
  process.exit(2);
}

const started = Date.now();
mode.demo = true;

// The independent digest check is built when a Rust toolchain is here; without one the run says so.
if (!existsSync(join(repo, "contracts", "target", "release", "digest-check"))) {
  const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
  if (cargo.status === 0) {
    console.log("Building the independent digest check (cargo)...");
    spawnSync("cargo", ["build", "--release", "--locked", "-p", "motion-carried-digest-check"], {
      cwd: join(repo, "contracts"),
      stdio: "inherit",
    });
  } else {
    console.log(
      "No Rust toolchain: the independent digest check is not built, and verify says so.",
    );
  }
}

/** One faucet call, retried with a growing wait: the faucet drops a request now and then. */
async function rootAccount() {
  let last = "";
  for (let i = 0; i < 6; i++) {
    try {
      return await newFundedKeypair(network);
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
      console.log(`The faucet did not answer (${last}); trying again.`);
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  throw new Error(`The test network's faucet is not answering: ${last}`);
}

console.log(`Motion Carried demo on the ${network.name}: ${chosen.map((s) => s.name).join(", ")}`);
const root = await rootAccount();
console.log(
  `Root account ${root.publicKey()}: made once from the faucet, it pays for every account below.`,
);
const plan = planFor(chosen.map((s) => s.name));
console.log(`Planned ${planCount(plan)} accounts, ${planTotal(plan)} XLM of the faucet's 10,000.`);
const funding = await prefund(root, plan);
console.log(
  `Created ${funding.created} of ${funding.wanted} accounts from the root in ${funding.hashes.length} transaction${funding.hashes.length === 1 ? "" : "s"}: ${funding.hashes.join(", ") || "none"}`,
);

for (const s of chosen) {
  const t0 = Date.now();
  beginSet(s.name);
  console.log(`\n--- ${s.name}: ${s.title}`);
  try {
    await import(s.module);
  } catch (e) {
    if (!(e instanceof ScriptEnded)) {
      record(
        s.name,
        `${s.title}: the set ran to its end`,
        "FAIL",
        e instanceof Error ? e.message : String(e),
        Date.now() - t0,
      );
    }
  }
  console.log(`--- ${s.name} took ${Math.round((Date.now() - t0) / 1000)} s`);
}

const fallbacks = faucetCallsAfterPrefund();
const all = claimResults();
const code = report(all, {
  title: `Motion Carried: ${all.length} claims on the Stellar ${network.name}`,
  slow: 8,
  setups: setupResults(),
});
const secs = Math.round((Date.now() - started) / 1000);
console.log(
  `Run time ${Math.floor(secs / 60)} min ${secs % 60} s. Faucet calls: 1 for the root${fallbacks ? ` and ${fallbacks} more because a set needed more accounts than planned` : ""}.`,
);
process.exit(code);
