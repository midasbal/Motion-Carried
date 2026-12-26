import { formatAmount, measurePriceFactor, newFundedKeypair } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { retriesUsed } from "./browser.js";
import { describeError } from "./checks.js";
import { beginSet, claimResults, record, report, setupResults } from "./claims.js";
import { installCrashNet } from "./crash-net.js";
import { EXIT, parseArgs } from "./demo-args.js";
import { type DigestState, ensureDigestCheck } from "./digest-build.js";
import {
  BASELINE_PRICES,
  blockedByPrices,
  PLAN_CEILING,
  type Prices,
  planCount,
  planFor,
  planTotal,
  priceLine,
  splitPlan,
} from "./plan.js";
import {
  chainReviver,
  REVIVED_DAYS,
  reachabilityProbes,
  readShared,
  reviveShared,
  sharedProblem,
  unreachableProblem,
} from "./preflight.js";
import { priceBlock } from "./price-block.js";
import { cleanupWarnings } from "./scratch.js";
import { storyHeader, toolingLine } from "./story-plan.js";
import {
  directFaucetCalls,
  faucetCallsAfterPrefund,
  mode,
  network,
  prefund,
  ScriptEnded,
  server,
} from "./support.js";
import { toolingSkips } from "./tooling.js";

/**
 * The run behind `npm run demo`: every live check in this repository as one run on the Stellar test
 * network, from a fresh clone, ending in one table of claims, each PASS, FAIL, OBSERVED or SKIP
 * with its evidence, and an exit status that is 0 only if no claim failed and no setup step broke.
 *
 * Funding: one faucet call makes a root account. Every other account is created from it, in as
 * few transactions as it takes, before the checks start (the plan is plan.ts: what the chosen sets
 * ask for, under the faucet's grant); a check that needs more than was planned, or an account the
 * network would not create, falls back to the faucet and the run says so. The root key is held in
 * memory for this run and never written or printed, so a run that stops partway cannot be
 * continued, but any part can be run again with --only or --from, which makes a fresh root. The
 * printed root address shows what was left.
 *
 * Before the faucet is asked, three light reads (the network answers, the shared contracts are
 * there) decide whether the run can work at all; each failure is one sentence and its own exit
 * status (see --help). A shared entry that is only archived is restored and extended with the root
 * account before the checks start, and the table records it. The options are in demo-args.ts. The set `story` (one treasury from
 * creation to audit pack, the core of the product in a few minutes) runs only when named, alone.
 */
const parsed = parseArgs(process.argv);
if (parsed.kind !== "run") throw new Error("demo-run starts from demo.ts");
const { chosen } = parsed;
const isStory = chosen.some((s) => s.name === "story");

let started = Date.now();
let claimsStarted = started;
let claimsEnded = 0;
let digest: DigestState = { built: false, reason: "not checked yet" };
let pricesHeader = "";
mode.demo = true;

/** Print the one table of what exists and return the exit status. */
function printReport(): number {
  const all = claimResults();
  const title = isStory
    ? `Motion Carried, the story: ${all.length} claims on the Stellar ${network.name}`
    : `Motion Carried: ${all.length} claims on the Stellar ${network.name}`;
  const end = claimsEnded || Date.now();
  return report(all, {
    title,
    slow: 8,
    setups: setupResults(),
    header: isStory
      ? [
          ...(pricesHeader ? [pricesHeader] : []),
          ...storyHeader({
            seconds: (end - started) / 1000,
            prefundSeconds: (claimsStarted - started) / 1000,
            faucet: { fallbacks: faucetCallsAfterPrefund(), direct: directFaucetCalls() },
            digest,
            toolSkips: toolingSkips(),
            poolBuild: mode.poolBuild,
          }),
        ]
      : [...(pricesHeader ? [pricesHeader] : []), toolingLine(toolingSkips())],
  });
}

installCrashNet(printReport);

/** Stop with one sentence and the exit status that names the cause. */
function stop(sentence: string, code: number): never {
  console.error(sentence);
  process.exit(code);
}

digest = ensureDigestCheck(parsed.digestBuild);

console.log(`Motion Carried demo on the ${network.name}: ${chosen.map((s) => s.name).join(", ")}`);
const unreachable = await unreachableProblem(reachabilityProbes(network, server));
if (unreachable) stop(unreachable, EXIT.unreachable);
const shared = await readShared(server, network).catch((e: unknown) =>
  stop(`The shared contracts could not be read: ${describeError(e)}`, EXIT.unreachable),
);
// An archived entry can be restored by anyone, so on the test network the run does that itself
// once it has an account; a missing one cannot be.
let sharedRentSpent = 0n;
const archived = shared.some((e) => e.state === "archived");
const missing = shared.some((e) => e.state === "missing");
if (missing || (archived && network.name !== "testnet"))
  stop(sharedProblem(shared) as string, EXIT.sharedContracts);

started = Date.now();
const plan = planFor(chosen.map((s) => s.name));
const makeRoot = async (): Promise<Keypair> =>
  newFundedKeypair(network, {
    attempts: 6,
    onRetry: (why) => console.log(`The faucet did not answer (${why}); trying again.`),
  }).catch((e: unknown) =>
    stop(`The test network's faucet is not answering: ${describeError(e)}`, EXIT.unreachable),
  );
// The first root is made before anything is sized, because the price of a deployment is read
// with an account that exists; the accounts of the plan are then sized from that price, and as
// many more roots are made as the plan needs.
const roots: Keypair[] = [await makeRoot()];
const prices: Prices = await measurePriceFactor(server, network, (roots[0] as Keypair).publicKey())
  .then((p) => ({ deploy: p.deploy, rent: p.rent }))
  .catch((e: unknown) => {
    console.log(
      `The network's prices could not be measured (${describeError(e)}): accounts are sized for the prices of 19 December 2026.`,
    );
    return BASELINE_PRICES;
  });
mode.prices = prices;
const parts = splitPlan(plan, PLAN_CEILING, prices);
while (roots.length < parts.length) roots.push(await makeRoot());
for (const [i] of parts.entries()) {
  console.log(
    `Root account ${(roots[i] as Keypair).publicKey()}: made once from the faucet, it pays for ${parts.length > 1 ? `part ${i + 1} of ${parts.length} of ` : ""}the accounts below.`,
  );
}
const root = roots[0] as Keypair;
if (archived) {
  const t0 = Date.now();
  const { line, spent } = await reviveShared(
    network,
    shared,
    chainReviver(server, network, root),
  ).catch((e: unknown) => stop(describeError(e), EXIT.sharedContracts));
  sharedRentSpent = spent;
  console.log(line);
  record(
    "preflight",
    `an archived shared contract does not stop the run: it is restored on the test network and extended to ${REVIVED_DAYS} days, paid by the run's root account`,
    "OBSERVED",
    line,
    Date.now() - t0,
  );
}
pricesHeader = priceLine(prices, plan, parts.length);
console.log(pricesHeader);
console.log(
  `Planned ${planCount(plan)} accounts, ${planTotal(plan, prices)} XLM in all (a root holds ${PLAN_CEILING} of the faucet's 10,000 at most): ${parts.length} root${parts.length > 1 ? "s" : ""}.`,
);
const fundings = [];
for (const [i, part] of parts.entries())
  fundings.push(await prefund(roots[i] as Keypair, part, prices));
const funding = {
  hashes: fundings.flatMap((f) => f.hashes),
  created: fundings.reduce((n, f) => n + f.created, 0),
  wanted: fundings.reduce((n, f) => n + f.wanted, 0),
};
console.log(
  `Created ${funding.created} of ${funding.wanted} accounts from the root${parts.length > 1 ? "s" : ""} in ${funding.hashes.length} transaction${funding.hashes.length === 1 ? "" : "s"}: ${funding.hashes.join(", ") || "none"}.`,
);

claimsStarted = Date.now();
for (const s of chosen) {
  const t0 = Date.now();
  beginSet(s.name);
  priceBlock.reason = undefined;
  const blocked = blockedByPrices(s.name, prices);
  if (blocked) {
    console.log(`\n--- ${s.name}: ${s.title}\n--- ${s.name} skipped: ${blocked}`);
    record(s.name, `${s.title}: the set needs a new smart treasury`, "SKIP", blocked, 0);
    continue;
  }
  console.log(`\n--- ${s.name}: ${s.title}`);
  try {
    await import(s.module);
  } catch (e) {
    if (!(e instanceof ScriptEnded)) {
      record(
        s.name,
        `${s.title}: the set ran to its end`,
        "FAIL",
        describeError(e),
        Date.now() - t0,
      );
    }
  }
  console.log(`--- ${s.name} took ${Math.round((Date.now() - t0) / 1000)} s`);
}
claimsEnded = Date.now();

const code = printReport();
const secs = Math.round((Date.now() - started) / 1000);
const fallbacks = faucetCallsAfterPrefund();
const direct = directFaucetCalls();
const faucetParts = [
  ...(direct
    ? [
        `${direct} asked outside the planned accounts (a key made with \`carried key new --fund\`, a treasury or a page key funded directly)`,
      ]
    : []),
  ...(fallbacks ? [`${fallbacks} more because a set needed more accounts than planned`] : []),
];
console.log(
  `Run time ${Math.floor(secs / 60)} min ${secs % 60} s. Faucet calls: ${parts.length + fallbacks + direct}, ${parts.length} for the root${parts.length > 1 ? "s" : ""}${faucetParts.length ? ` and ${faucetParts.join(" and ")}` : ""}.`,
);
if (retriesUsed.length > 0)
  console.log(
    `Try again used by a claim: ${retriesUsed.length} time${retriesUsed.length > 1 ? "s" : ""} (each logged above with what the page showed).`,
  );
if (cleanupWarnings.length > 0)
  console.log(
    `Cleanup warnings (${cleanupWarnings.length}, no claim failed because of them): ${cleanupWarnings.join("; ")}`,
  );
if (sharedRentSpent > 0n)
  console.log(
    `Shared contract rent paid by the root account: ${formatAmount(sharedRentSpent)} XLM (restore and extension of archived shared entries, see the line printed at the start).`,
  );
process.exit(code);
