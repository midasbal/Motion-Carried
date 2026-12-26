import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { repoPath } from "./live/repo.js";

const source = (...parts: string[]): string => readFileSync(repoPath(...parts), "utf8");

/** What a payout needs to be checked and drafted lives in core; a front end only calls it. */
const COMPOSITION = [
  "createSmartPayoutChecked",
  "createSmartPayout",
  "composeClassicPayout",
  "evaluatePreflight",
  "gatherFacts",
  "planClassicChunks",
  "slotCollision",
  "highestOpen",
  "createSmartProposalChecked",
  "classicPaymentOperations",
];

test("the web page and the command line draft a payout through the same core function, and the page composes nothing itself", () => {
  const page = [
    source("packages", "web", "src", "data", "propose.ts"),
    source("packages", "web", "src", "pages", "propose.tsx"),
  ].join("\n");
  const cli = source("packages", "cli", "src", "commands", "propose.ts");
  assert.match(page, /\bpreparePayout\b/);
  assert.match(cli, /\bpreparePayout\b/);
  for (const name of COMPOSITION) {
    assert.doesNotMatch(page, new RegExp(`\\b${name}\\b`), `the web page uses ${name}`);
    assert.doesNotMatch(cli, new RegExp(`\\b${name}\\b`), `the command line uses ${name}`);
  }
  // Both read the list with core's reader and report its problems in core's sentence.
  assert.match(page, /\bparsePayeeCsv\b/);
  assert.match(page, /\bpayeeListProblemsText\b/);
  assert.match(source("packages", "cli", "src", "payout.ts"), /\bpayeeListProblemsText\b/);
});

/** What making a treasury takes lives in core; a front end only calls it. */
const CREATION = [
  "setupSafeTreasury",
  "buildCreatePlan",
  "createSetupParams",
  "estimateCreateCost",
  "estimateSmartAccountDeploy",
  "estimateContractDeploy",
  "fundsProblem",
  "renderCreatePlan",
  "deployContract",
  "extendOwnEntries",
  "registerOnCreation",
  "recoveryText",
  "unknownDeploymentText",
  "bootstrapRule",
];

test("the web page and the command line make a treasury through the same core functions, and neither composes the setup itself", () => {
  const page = [
    source("packages", "web", "src", "data", "create.ts"),
    source("packages", "web", "src", "pages", "create.tsx"),
  ].join("\n");
  const cli = source("packages", "cli", "src", "commands", "create.ts");
  for (const [who, text] of [
    ["web page", page],
    ["command line", cli],
  ] as const) {
    for (const name of ["prepareCreate", "runCreate", "explainStop"]) {
      assert.match(text, new RegExp(`\\b${name}\\b`), `the ${who} does not call ${name}`);
    }
    for (const name of CREATION) {
      assert.doesNotMatch(text, new RegExp(`\\b${name}\\b`), `the ${who} uses ${name}`);
    }
  }
});

/** What an order's payment takes lives in core; a front end only calls `triggerOrder`. */
const ORDER_COMPOSITION = [
  "orderAuthorization",
  "withRuleSignature",
  "orderSignature",
  "transferInvocation",
  "freshNonce",
  "transferTransaction",
  "simulateOrderPayment",
  "reconciliationProblems",
  "restoreEntries",
  "sendSoroban",
  "prepareSorobanTransaction",
];

test("the web page and the command line send an order's payment through core's triggerOrder, and the page composes nothing itself", () => {
  const page = [
    source("packages", "web", "src", "data", "orders.ts"),
    source("packages", "web", "src", "pages", "treasury.tsx"),
  ].join("\n");
  const cli = source("packages", "cli", "src", "commands", "order.ts");
  assert.match(page, /\btriggerOrder\b/);
  assert.match(cli, /\btriggerOrder\b/);
  for (const name of ORDER_COMPOSITION.filter((n) => n !== "simulateOrderPayment")) {
    assert.doesNotMatch(page, new RegExp(`\\b${name}\\b`), `the web page uses ${name}`);
    assert.doesNotMatch(cli, new RegExp(`\\b${name}\\b`), `the command line uses ${name}`);
  }
  // Both read the list and the payee check with core's functions, and the page keeps no reading of its own.
  for (const text of [page, cli]) assert.match(text, /\borderPreflight\b/);
  assert.match(page, /\breadOrderListing\b/);
  assert.match(cli, /\breadOrderListing\b/);
  assert.doesNotMatch(
    page,
    /\bordersOf\b|\bstatusOf\b|\bstateText\b/,
    "the page reads orders itself",
  );
});

/** What a governance change and a standing order take lives in core; a front end only states what a person chose and calls it. */
const GOVERN_COMPOSITION = [
  "planSmartGovernance",
  "smartGovernCalls",
  "readRuleStructs",
  "structRulesOf",
  "createSmartProposal",
  "createSmartProposalChecked",
  "orderCreateProblems",
  "orderRuleOf",
  "describeOp",
  "NEW_RULE_ID",
];
const OP_LITERAL =
  /kind:\s*"(set-threshold|set-limit|set-expiry|remove-rule|add-signer|remove-signer|add-order)"/;

test("the web pages and the command line plan, draft and compose a governance change and a standing order through the same core functions, and no page composes one itself", () => {
  const web = [
    source("packages", "web", "src", "data", "govern.ts"),
    source("packages", "web", "src", "data", "govern-rules.ts"),
    source("packages", "web", "src", "pages", "govern-panel.tsx"),
    source("packages", "web", "src", "pages", "govern.tsx"),
    source("packages", "web", "src", "pages", "govern-forms.tsx"),
    source("packages", "web", "src", "pages", "order-forms.tsx"),
    source("packages", "web", "src", "pages", "treasury.tsx"),
  ].join("\n");
  const govern = source("packages", "cli", "src", "commands", "govern.ts");
  const order = source("packages", "cli", "src", "commands", "order.ts");
  for (const name of ["planGovernanceChange", "draftGovernanceProposal"]) {
    assert.match(web, new RegExp(`\\b${name}\\b`), `the web page does not call ${name}`);
    assert.match(govern, new RegExp(`\\b${name}\\b`), `the command line does not call ${name}`);
  }
  for (const name of ["composeThreshold", "composeOrderCreate", "composeOrderCancel"]) {
    assert.match(web, new RegExp(`\\b${name}\\b`), `the web page does not call ${name}`);
  }
  assert.match(govern, /\bcomposeThreshold\b/);
  for (const name of [
    "composeAddSigner",
    "composeRemoveSigner",
    "composeLimit",
    "composeExpiry",
    "composeRemoveRule",
  ]) {
    assert.match(govern, new RegExp(`\\b${name}\\b`), `the govern command does not call ${name}`);
    assert.match(web, new RegExp(`\\b${name}\\b`), `the web page does not call ${name}`);
  }
  assert.match(order, /\bcomposeOrderCreate\b/);
  assert.match(order, /\bcomposeOrderCancel\b/);
  // Cancelling a proposal and withdrawing an approval: the same proof messages, the same pool calls,
  // and the same reading of whose approval is whose, from core.
  const lifecycleWeb = source("packages", "web", "src", "data", "lifecycle.ts");
  const lifecycleCli = source("packages", "cli", "src", "commands", "cancel.ts");
  for (const name of ["ownApprovalOf", "\\.cancel\\(", "\\.withdraw\\("]) {
    assert.match(lifecycleWeb, new RegExp(name), `the web page does not use ${name}`);
    assert.match(lifecycleCli, new RegExp(name), `the command line does not use ${name}`);
  }
  for (const [who, text] of [
    ["web page", web],
    ["govern command", govern],
    ["order command", order],
  ] as const) {
    for (const name of GOVERN_COMPOSITION) {
      assert.doesNotMatch(text, new RegExp(`\\b${name}\\b`), `the ${who} uses ${name}`);
    }
    assert.doesNotMatch(text, OP_LITERAL, `the ${who} writes a governance operation itself`);
  }
});

/** Every source file of the product and its live checks, without tests, builds and installed code. */
function productSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "test") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
    }
  };
  for (const pkg of readdirSync(repoPath("packages"))) walk(repoPath("packages", pkg, "src"));
  walk(repoPath("scripts"));
  return out;
}

test("every Soroban transaction is built, signed and sent by the one sender, so none can skip the fee-bump that a fee over the plain limit needs", () => {
  const files = productSources().map((path) => ({
    name: relative(repoPath(), path).split("\\").join("/"),
    text: readFileSync(path, "utf8"),
  }));
  const only = (pattern: RegExp, allowed: readonly string[], what: string): void => {
    const found = files.filter((f) => pattern.test(f.text)).map((f) => f.name);
    for (const name of found) assert.ok(allowed.includes(name), `${what} is used in ${name}`);
    for (const name of allowed) assert.ok(found.includes(name), `${name} no longer ${what}`);
  };
  // Only the network layer talks to the node's send call, and only the sender calls that layer.
  only(/\.sendTransaction\(/, ["packages/core/src/send.ts"], "sends to the node");
  only(
    /\bsendRetrying\(/,
    ["packages/core/src/send.ts", "packages/core/src/soroban-send.ts"],
    "retries a send",
  );
  // The SDK's own preparation refuses a fee that does not fit, so it is called in the sender and nowhere else.
  only(/\.prepareTransaction\(/, ["packages/core/src/soroban-send.ts"], "prepares a transaction");
  // A transaction with Soroban data that goes anywhere is built there; the two others only simulate.
  only(
    /\.setSorobanData\(/,
    [
      "packages/core/src/soroban-send.ts",
      "packages/core/src/rent/price.ts",
      "packages/core/src/rent/ttl.ts",
    ],
    "attaches Soroban data",
  );
  for (const name of ["packages/core/src/rent/price.ts", "packages/core/src/rent/ttl.ts"]) {
    const text = files.find((f) => f.name === name)?.text ?? "";
    assert.match(text, /simulat/i, `${name} attaches Soroban data only to read prices`);
  }
  // The front ends call core's functions for every send and never the sender's parts.
  for (const f of files.filter(
    (x) => x.name.startsWith("packages/web/") || x.name.startsWith("packages/cli/"),
  )) {
    assert.doesNotMatch(
      f.text,
      /\b(sendSoroban|signSoroban|buildSorobanTransaction|prepareSorobanTransaction|FORCE_WRAP_SWITCH|forceWrap)\b/,
      f.name,
    );
  }
});

test("every command that hands a transaction to a signer calls the main-network guard in its run, not only names it somewhere in the file", () => {
  // The call, with the network the command runs on, before anything is read or made.
  const call = /assertSigningAllowed\(\s*ctx\.network\s*\)/;
  const hands = /sep7SignUri\(|signClassic\(|fundFromFriendbot\(/;
  // Each of these names the call in a helper the command's run reaches, reviewed one by one.
  const reviewed: Readonly<Record<string, string>> = {};
  const commands = readdirSync(repoPath("packages/cli/src/commands")).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );
  const missing = commands.filter((f) => {
    const text = readFileSync(repoPath(`packages/cli/src/commands/${f}`), "utf8");
    return hands.test(text) && !call.test(text) && !(f in reviewed);
  });
  assert.deepEqual(
    missing,
    [],
    "these commands hand something to a signer and never call the guard",
  );
  // The SEP-7 link command calls it first, before it loads anything.
  const sep7 = readFileSync(repoPath("packages/cli/src/commands/sep7.ts"), "utf8");
  const body = sep7.slice(sep7.indexOf("async run("));
  assert.ok(
    body.search(call) >= 0 && body.search(call) < body.indexOf("loadProposal("),
    "carried sep7 calls the guard before it loads the proposal",
  );
});

test("every product file that signs, sends or asks the faucet names the main-network guard, or is on a short reviewed list", () => {
  const sign = /\.sign\(|signAuthEntry|signTransaction\(|\.sendTransaction\(|fundFromFriendbot\(/;
  const guarded =
    /assertSigningAllowed|assertSigningPassphrase|signingNetwork|createRefusal|pageKeyRefusal|signingRefusal/;
  // Each of these only names a signing call in a type or a sentence, or signs a message that is not a transaction.
  const reviewed: Readonly<Record<string, string>> = {
    "packages/web/src/pages/approve.tsx":
      "a sentence that names signAuthEntry for a person to read",
    "packages/web/src/data/signers.ts":
      "the wallet's interface; the page's callers are guarded where they sign",
    "packages/core/src/proposals/signing.ts":
      "a comment naming a wallet's call; it builds preimages and signs nothing",
    "packages/core/src/pool/proof.ts":
      "signs a message for the pool (a proposer or an action proof), never a transaction",
    "packages/core/src/books/pack-fixture.ts":
      "a recorded test world: it signs the envelopes of a made-up account for a replayed chain and sends nothing",
  };
  const unguarded = productSources()
    .map((path) => relative(repoPath(), path).split("\\").join("/"))
    .filter((name) => name.startsWith("packages/") && !name.includes("/lab/"))
    .filter((name) => {
      const text = readFileSync(repoPath(name), "utf8");
      return sign.test(text) && !guarded.test(text);
    });
  for (const name of unguarded) {
    assert.ok(
      name in reviewed,
      `${name} signs, sends or asks the faucet and does not name the main-network guard: guard it, or review it onto the list with the reason`,
    );
  }
  for (const name of Object.keys(reviewed)) {
    assert.ok(unguarded.includes(name), `${name} no longer needs to be on the reviewed list`);
  }
});
