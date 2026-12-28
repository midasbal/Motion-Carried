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

/**
 * For each feature: the files of the page and of the command line, and the core functions both must
 * call. A function missing from either side means that side does the step some other way.
 */
const SHARED: readonly { feature: string; page: string[]; cli: string[]; names: string[] }[] = [
  {
    feature: "extending rent",
    page: ["packages/web/src/data/rent.ts"],
    cli: ["packages/cli/src/commands/extend.ts"],
    names: ["planExtend", "maxFeeOf", "runExtend", "extendPlanText", "priceText"],
  },
  {
    feature: "restoring an archived entry",
    page: ["packages/web/src/data/rent.ts"],
    cli: ["packages/cli/src/commands/restore.ts"],
    names: ["planRestore", "maxFeeOf", "runRestore", "restorePlanText", "restoredDays"],
  },
  {
    feature: "the drill",
    page: ["packages/web/src/data/drill.ts"],
    cli: ["packages/cli/src/commands/drill.ts"],
    names: ["drillLoss", "drillEachKey", "recoveryCommands", "renderDrill", "renderEachKey"],
  },
  {
    feature: "reading a replacement signer's line",
    page: ["packages/web/src/data/drill.ts"],
    cli: ["packages/cli/src/commands/create-classic.ts"],
    names: ["parseClassicSignerLine"],
  },
  {
    feature: "the audit pack",
    page: ["packages/web/src/data/treasury.ts"],
    cli: ["packages/cli/src/commands/books.ts"],
    names: ["buildAuditPack", "describeAuditPack", "bundlesOf"],
  },
  {
    feature: "the books",
    page: ["packages/web/src/data/treasury.ts"],
    cli: ["packages/cli/src/commands/books.ts"],
    names: ["renderStatement", "renderSpendingReport", "spendingReport", "spendingCsv"],
  },
  {
    feature: "checking an audit pack",
    page: ["packages/web/src/data/verify.ts"],
    cli: ["packages/cli/src/commands/books.ts"],
    names: ["renderAuditVerification"],
  },
  {
    feature: "approving",
    page: ["packages/web/src/data/approve.ts"],
    cli: ["packages/cli/src/commands/approve.ts"],
    names: ["intakeSignedXdrs", "storedSignerLabel", "nextChunkStanding", "delegateIsSigner"],
  },
  {
    feature: "executing",
    page: ["packages/web/src/data/execute.ts"],
    cli: ["packages/cli/src/commands/execute.ts"],
    names: [
      "executeNextSmartChunk",
      "executeNextClassicChunk",
      "nextChunk",
      "settleEarlier",
      "describeBalanceCheck",
      "describeFeeBump",
      "syncSentNotes",
      "statusWords",
    ],
  },
];

test("rent, the drill, the audit pack, the books, approving and executing call the same core functions in the page and in the command line", () => {
  for (const f of SHARED) {
    for (const [who, files] of [
      ["page", f.page],
      ["command line", f.cli],
    ] as const) {
      const text = withoutComments(files.map((file) => source(...file.split("/"))).join("\n"));
      for (const name of f.names) {
        assert.match(
          text,
          new RegExp(`\\b${name}\\b`),
          `${f.feature}: the ${who} does not call ${name}`,
        );
      }
    }
  }
});

test("the pages of rent, the drill, the audit pack, approving and executing build no transaction, entry or operation themselves", () => {
  const compose =
    /\b(TransactionBuilder|encodeAuthPayload|assembleAuthEntries|buildNestedEntry|simulateTransaction|authorizeEntry)\b|\bOperation\.\w+\(|\bnew xdr\./;
  for (const file of [
    "packages/web/src/data/rent.ts",
    "packages/web/src/data/drill.ts",
    "packages/web/src/data/treasury.ts",
    "packages/web/src/data/approve.ts",
    "packages/web/src/data/execute.ts",
    "packages/web/src/pages/rent.tsx",
    "packages/web/src/pages/drill.tsx",
    "packages/web/src/pages/approve.tsx",
    "packages/web/src/pages/execute.tsx",
  ]) {
    assert.doesNotMatch(
      withoutComments(source(...file.split("/"))),
      compose,
      `${file} composes a step itself`,
    );
  }
});

test("a signer carries one label on every page and command: none writes a passkey's label by hand or reads a signer's name below core's label", () => {
  const byHand = /passkey\s*(?:\$\{[^}]*fingerprint|\{[^}]*fingerprint)/i;
  const below = /\bsignerName\(/;
  for (const path of productSources()) {
    const file = relative(repoPath(), path).split("\\").join("/");
    if (!/^packages\/(web|cli)\//.test(file) || file.includes("/lab/")) continue;
    const text = withoutComments(readFileSync(path, "utf8"));
    assert.doesNotMatch(
      text,
      byHand,
      `${file} writes a passkey's label itself: use passkeyLabel or signerLabel`,
    );
    assert.doesNotMatch(text, below, `${file} names a signer below signerLabel`);
  }
  // The pages and the command line that name signers call core's one label.
  for (const file of [
    "packages/web/src/data/govern-rules.ts",
    "packages/web/src/data/drill.ts",
    "packages/cli/src/commands/govern.ts",
  ]) {
    assert.match(
      source(...file.split("/")),
      /\bsignerLabel\b|\bsignerLabeller\b/,
      `${file} does not use core's label`,
    );
  }
});

test("a proposal's status is worded by core's one function wherever a page or a command prints it", () => {
  const raw =
    /\$\{(?:[\w.]*\.)?(?:proposal|p)\.status\}|plain\((?:[\w.]*\.)?(?:proposal|p)\.status\)/;
  for (const path of productSources()) {
    const file = relative(repoPath(), path).split("\\").join("/");
    if (!/^packages\/(web|cli)\//.test(file)) continue;
    assert.doesNotMatch(
      withoutComments(readFileSync(path, "utf8")),
      raw,
      `${file} prints a proposal's raw status: use statusWords`,
    );
  }
});

/** A source file without its comments, with the lines kept so a position still means the same line. */
const withoutComments = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

/**
 * A file cut into its functions: a block begins at a function, an arrow function bound to a name or
 * a method, and runs to the next one. What is above the first is the block "(top)".
 */
function functionsOf(text: string): { name: string; body: string }[] {
  const start =
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\(|<)|^ {2}(?:override\s+)?(?:async\s+)?(\w+)\s*\([^)]*\)[^;{=]*\{\s*$/;
  const control = new Set(["if", "for", "while", "switch", "catch", "return", "else"]);
  const blocks: { name: string; lines: string[] }[] = [{ name: "(top)", lines: [] }];
  for (const line of withoutComments(text).split("\n")) {
    const m = start.exec(line);
    const name = m?.[1] ?? m?.[2] ?? m?.[3];
    if (name !== undefined && !control.has(name)) blocks.push({ name, lines: [] });
    (blocks.at(-1) as { lines: string[] }).lines.push(line);
  }
  return blocks.map((b) => ({ name: b.name, body: b.lines.join("\n") }));
}

/** Whether a live harness function stays on the test network: its file names it and the function never names the main one. */
function harnessOnTestnet(fileText: string, body: string): boolean {
  const main = /mainnet|Networks\.PUBLIC|MAINNET/i;
  return /testnet/i.test(fileText) && !main.test(body);
}

/**
 * Where in `body` the first guard call whose effect is kept starts, or -1. A guard that returns a
 * value counts only when the call is the right side of an assignment, a condition, a return, an
 * argument or part of an expression, never a bare statement that drops the answer.
 */
function usedGuardAt(body: string, guard: RegExp, returns: RegExp): number {
  for (const m of body.matchAll(new RegExp(guard.source, "g"))) {
    const at = m.index ?? 0;
    if (!returns.test(m[0])) return at;
    const lineStart = body.lastIndexOf("\n", at) + 1;
    const before = body.slice(lineStart, at).trim();
    if (before === "" || before === "await") continue;
    const held = /(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?$/.exec(before);
    if (held?.[1] !== undefined) {
      const after = body.slice(at + m[0].length);
      if (new RegExp(`\\b${held[1]}\\b`).test(after)) return at;
      continue;
    }
    return at;
  }
  return -1;
}

test("every function that signs, sends or asks the faucet calls the main-network guard before it does, or is on a short reviewed list, so one mention of the guard in a file clears no other call", () => {
  const sign =
    /\.sign\(|signAuthEntry|signAuthEntries\(|authorizeEntry\(|signTransaction\(|\.sendTransaction\(|\.submitTransaction\(|(?<!function )fundFromFriendbot\(/;
  const guard =
    /\b(?:assertSigningAllowed|assertSigningPassphrase|signingNetwork|createRefusal|pageKeyRefusal|signingRefusal)\(/g;
  // These return a refusal to act on; a call whose answer is thrown away guards nothing. The others
  // throw, so calling them is the guard.
  const returns = /\b(?:createRefusal|pageKeyRefusal|signingRefusal)\(/;
  // Each of these names a signing call in a type, hands the call to a caller that guards it, signs a
  // message that is not a transaction, or asks the faucet (which asserts the guard itself).
  const reviewed: Readonly<Record<string, string>> = {
    "packages/cli/src/commands/key.ts#fundKey":
      "asks the faucet, which asserts the guard in the call",
    "packages/core/src/testnet.ts#newFundedKeypair":
      "asks the faucet, which asserts the guard in the call",
    "packages/web/src/data/execute.ts#pageKeyFor":
      "asks the faucet, which asserts the guard in the call; every caller passes the page's refusal first",
    "packages/core/src/pool/proof.ts#signProposer":
      "signs a message for the pool (a proposer proof), never a transaction",
    "packages/core/src/pool/proof.ts#signMessage":
      "signs a message for the pool, never a transaction",
    "packages/core/src/books/pack-fixture.ts#chain":
      "a recorded test world: it signs the envelopes of a made-up account for a replayed chain and sends nothing",
    "packages/web/src/data/signers.ts#(top)":
      "the wallet's interface (types only); the page's callers are guarded where they sign",
    "packages/web/src/data/signers.ts#walletTxSigner":
      "the wallet's interface; the page's callers are guarded where they sign",
    "scripts/live/check-fix.ts#shape":
      "live harness: sets up a throwaway test network account with its own key; the file also reads the main network and this function never names it",
    "scripts/live/signing-pages.ts#signedExport":
      "live harness: signs an exported transaction with a throwaway key and sends nothing",
    "packages/core/src/accounts/approvals.ts#assembleAuthEntries":
      "wraps signatures that already exist into the entry; its callback signs nothing and holds no key",
    "packages/web/src/signers/kits.ts#signAuthEntry":
      "the wallet adapter's one method; the page that calls it is guarded where it signs",
    "packages/web/src/pages/approve.tsx#ApproveBody":
      "a sentence that names signAuthEntry for a person to read",
  };
  const unguarded: string[] = [];
  for (const path of productSources()) {
    const file = relative(repoPath(), path).split("\\").join("/");
    for (const fn of functionsOf(readFileSync(path, "utf8"))) {
      const call = fn.body.search(sign);
      if (call < 0) continue;
      const guarded = usedGuardAt(fn.body, guard, returns);
      if (guarded >= 0 && guarded <= call) continue;
      // The live harness signs only with throwaway keys it made, on the test network its file
      // names, and the function itself never names the main network.
      if (
        file.startsWith("scripts/live/") &&
        harnessOnTestnet(readFileSync(path, "utf8"), fn.body)
      ) {
        continue;
      }
      unguarded.push(`${file}#${fn.name}`);
    }
  }
  assert.deepEqual(
    unguarded.filter((name) => !(name in reviewed)),
    [],
    "these sign, send or ask the faucet without calling the main-network guard first: guard each, or review it onto the list with the reason",
  );
  for (const name of Object.keys(reviewed)) {
    assert.ok(unguarded.includes(name), `${name} no longer needs to be on the reviewed list`);
  }
});

test("the scan of functions sees a call that a mention elsewhere in the file would have hidden", () => {
  const fns = functionsOf(
    [
      "export function sends(tx) {",
      "  return server.sendTransaction(tx);",
      "}",
      "export function guarded(ctx, tx) {",
      "  assertSigningAllowed(ctx.network);",
      "  return server.sendTransaction(tx);",
      "}",
      "// assertSigningAllowed( only in a comment",
      "export function viaComment(tx) {",
      "  return server.sendTransaction(tx);",
      "}",
    ].join("\n"),
  );
  assert.deepEqual(
    fns.map((f) => f.name),
    ["(top)", "sends", "guarded", "viaComment"],
  );
  const sign = /\.sendTransaction\(/;
  const guard = /\bassertSigningAllowed\(/;
  const bad = fns
    .filter(
      (f) =>
        sign.test(f.body) &&
        !(f.body.search(guard) >= 0 && f.body.search(guard) < f.body.search(sign)),
    )
    .map((f) => f.name);
  assert.deepEqual(bad, ["sends", "viaComment"]);
});

test("a guard whose answer is thrown away, or stored and never read, is not taken for a guard", () => {
  const sign = /\.sendTransaction\(/;
  const guard = /\b(?:assertSigningAllowed|createRefusal)\(/;
  const returns = /\bcreateRefusal\(/;
  const guardedAt = (text: string): boolean => {
    const at = usedGuardAt(text, guard, returns);
    return at >= 0 && at < text.search(sign);
  };
  assert.equal(guardedAt("assertSigningAllowed(n);\nserver.sendTransaction(tx);"), true);
  assert.equal(guardedAt("createRefusal(app);\nserver.sendTransaction(tx);"), false);
  assert.equal(guardedAt("await createRefusal(app);\nserver.sendTransaction(tx);"), false);
  assert.equal(
    guardedAt("const r = createRefusal(app);\nserver.sendTransaction(tx);"),
    false,
    "stored and never read",
  );
  assert.equal(
    guardedAt("const r = createRefusal(app);\nif (r) return r;\nserver.sendTransaction(tx);"),
    true,
  );
  assert.equal(guardedAt("if (createRefusal(app)) return;\nserver.sendTransaction(tx);"), true);
  // The two calls the scan did not know about are signing calls.
  for (const text of ["authorizeEntry(e, k)", "signAuthEntries(e)"]) {
    assert.match(
      text,
      /signAuthEntries\(|authorizeEntry\(/,
      "named in the signing pattern of the scan",
    );
  }
});

test("a send to Horizon and a node client are made in one place each: the sender, and the wrapper that holds a lagging read", () => {
  const files = productSources().map((path) => ({
    name: relative(repoPath(), path).split("\\").join("/"),
    text: withoutComments(readFileSync(path, "utf8")),
  }));
  const only = (pattern: RegExp, allowed: readonly string[], what: string): void => {
    const found = files.filter((f) => pattern.test(f.text)).map((f) => f.name);
    for (const name of found) assert.ok(allowed.includes(name), `${what} in ${name}`);
    for (const name of allowed) assert.ok(found.includes(name), `${name} no longer ${what}`);
  };
  // Two live checks play the wallet that sends a transaction itself, on the test network, to see it refused or accepted.
  only(
    /\.submitTransaction\(/,
    ["packages/core/src/send.ts", "scripts/live/cli.ts", "scripts/live/proposals-classic.ts"],
    "submits to Horizon",
  );
  // Every node client is wrapped where it is made, so none skips the read limit and the held read.
  for (const f of files) {
    for (const m of f.text.matchAll(/new rpc\.Server\(/g)) {
      // The wrapper's opening may be followed by a line break when its call is long.
      const before = f.text.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
      assert.match(before, /retryingReads\(\s*$/, `a bare rpc.Server in ${f.name}`);
    }
  }
});
