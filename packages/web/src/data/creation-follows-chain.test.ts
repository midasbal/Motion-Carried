import assert from "node:assert/strict";
import { test } from "node:test";
import { recordFollowingChain } from "./create-resume.js";
import {
  creationLine,
  creationOfAccount,
  noteCreationOf,
  startCreation,
} from "./creation-record.js";
import { fakePool, testApp } from "./test-support.js";

const ACCOUNT = "CC5MW2BD726WNLVCKBEQ6LGMQFCLX26J4O3XP3YIDYJXNHHXANMNSXR3";
const FORM = { limit: "100", noLimit: false, period: "day" as const, governance: "", payout: "2" };

function kept() {
  const rows = new Map<string, string>();
  const store = {
    getItem: (k: string) => rows.get(k) ?? null,
    setItem: (k: string, v: string) => void rows.set(k, v),
  };
  const plan = {
    token: "AB12CD34",
    mode: "handover",
    input: { network: "testnet", name: "grants" },
  };
  assert.ok(startCreation(store, plan as never, ["delegated:G1"], 10, FORM));
  assert.ok(
    noteCreationOf(store, "testnet", "AB12CD34", { account: ACCOUNT, stage: "created" }, 11),
  );
  return store;
}

test("the record of a creation follows the chain: a handover whose rule 0 is gone is marked finished once and the warning goes", async () => {
  const store = kept();
  const app = testApp(fakePool({}));
  const before = creationOfAccount(store, "testnet", ACCOUNT);
  assert.match(creationLine(before as never), /not finished.*Do not fund it/);
  let asked = 0;
  const finished = async () => {
    asked += 1;
    return { kind: "finished", account: ACCOUNT } as const;
  };
  const after = await recordFollowingChain(app, store, [], ACCOUNT, finished);
  assert.equal(after?.stage, "finished");
  assert.match(creationLine(after as never), /finished: setup rule 0 was removed/);
  assert.doesNotMatch(creationLine(after as never), /Do not fund/);
  // Kept: the next look does not ask the chain again.
  assert.equal((await recordFollowingChain(app, store, [], ACCOUNT, finished))?.stage, "finished");
  assert.equal(asked, 1);
});

test("a creation the chain says is still unfinished, or that cannot be read, keeps its warning", async () => {
  const app = testApp(fakePool({}));
  for (const answer of [
    async () => ({ kind: "cannot", text: "no plan" }) as const,
    async () => {
      throw new Error("the node did not answer");
    },
  ]) {
    const store = kept();
    const after = await recordFollowingChain(app, store, [], ACCOUNT, answer as never);
    assert.equal(after?.stage, "created");
    assert.match(creationLine(after as never), /not finished/);
  }
  // A treasury this browser did not make has no record to follow.
  assert.equal(await recordFollowingChain(app, kept(), [], `${ACCOUNT.slice(0, -1)}4`), undefined);
});
