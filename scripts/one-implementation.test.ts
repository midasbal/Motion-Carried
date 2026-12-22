import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
