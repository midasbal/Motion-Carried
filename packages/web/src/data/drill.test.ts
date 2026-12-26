import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildAuthorityMap,
  drillEachKey,
  drillLoss,
  plain,
  recoveryCommands,
  renderDrill,
  renderEachKey,
  TESTNET,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { loadDrillChoices, runDrill, runDrillEach } from "./drill.js";
import type { AppEnv } from "./env.js";
import type { TreasuryReads } from "./treasury-read.js";

const keys = Array.from({ length: 4 }, () => Keypair.random().publicKey());
const treasury = Keypair.random().publicKey();
const input = {
  kind: "classic" as const,
  account: {
    id: treasury,
    signers: keys.slice(0, 3).map((key) => ({ key, weight: 1, type: "ed25519_public_key" })),
    thresholds: { low: 1, medium: 2, high: 2 },
  },
};
const reads = (asked: string[] = []): TreasuryReads => ({
  authority: async () => {
    asked.push("authority");
    return input;
  },
  rules: async () => [],
  health: async () => {
    throw new Error("the drill never reads the rent screen");
  },
  renew: () => undefined,
});
const app = { network: TESTNET, signerNames: () => new Map() } as unknown as AppEnv;
const keep = (s: string): string => plain(s, { keep: "\n" });

test("the drill the page shows is the words the command line prints, and it reads the shared authority only", async () => {
  const asked: string[] = [];
  const answer = await runDrill(app, treasury, [keys[0] as string], reads(asked));
  const map = buildAuthorityMap(input);
  const result = drillLoss(input, [keys[0] as string], { allowLowering: false, replaceWith: [] });
  const how = recoveryCommands(TESTNET.name, treasury, result.draft, map, () => []);
  assert.equal(answer.text, keep(renderDrill(result, how)));
  assert.equal(answer.possible, result.recovery.possible);
  assert.deepEqual(answer.commands, how.commands);
  assert.deepEqual(asked, ["authority"]);
});

test("a replacement signer is added in the same change, and the draft is the one the command line makes", async () => {
  const answer = await runDrill(app, treasury, [keys[0] as string], reads(), {
    replace: `${keys[3]}:2`,
  });
  const result = drillLoss(input, [keys[0] as string], {
    allowLowering: false,
    replaceWith: [{ key: keys[3] as string, weight: 2 }],
  });
  const how = recoveryCommands(
    TESTNET.name,
    treasury,
    result.draft,
    buildAuthorityMap(input),
    () => [],
  );
  assert.equal(answer.text, keep(renderDrill(result, how)));
  assert.match(answer.text, new RegExp((keys[3] as string).slice(0, 6)));
});

test("the drill of every key in turn is the command line's, and the choices are the signers of the map", async () => {
  const each = await runDrillEach(app, treasury, reads());
  assert.equal(each.text, keep(renderEachKey(buildAuthorityMap(input), drillEachKey(input))));
  assert.equal(each.possible, undefined);
  assert.deepEqual(each.commands, []);
  const choices = await loadDrillChoices(app, reads());
  assert.equal(choices.classic, true);
  assert.deepEqual(
    choices.signers.map((s) => s.id),
    buildAuthorityMap(input).signers.map((s) => s.id),
  );
});

test("a drill that names no key, a key that is not a signer, or a replacement that is not a line is refused in a sentence", async () => {
  await assert.rejects(runDrill(app, treasury, [], reads()), /Mark at least one key as lost/);
  await assert.rejects(
    runDrill(app, treasury, [keys[3] as string], reads()),
    /is not a signer of this treasury\. Its signers:/,
  );
  await assert.rejects(
    runDrill(app, treasury, [keys[0] as string], reads(), { replace: "alice" }),
    /holds no keys by name/,
  );
});

test("a replacement signer on a smart treasury is refused, as the command line refuses it", async () => {
  const smart = {
    kind: "smart" as const,
    state: { rules: [], ledger: 1 },
  };
  await assert.rejects(
    runDrill(
      app,
      treasury,
      ["x"],
      { ...reads(), authority: async () => smart as never },
      { replace: `${keys[3]}:1` },
    ),
    /On a smart treasury recover first/,
  );
});
