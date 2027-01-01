import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { defaultThresholds } from "@motion-carried/core";
import {
  derivedNow,
  deriveGuideStep,
  endSentence,
  GUIDE_KEY,
  GUIDE_PASSKEY_NAMES,
  type GuideFacts,
  type GuideReads,
  type GuideRecord,
  guideReadsOf,
  type ListedProposal,
  leaveGuide,
  makePasskeysLabel,
  type NextAction,
  nextOf,
  nextStepWords,
  noteGuide,
  PREVIEW_GOVERN,
  PREVIEW_ORDER,
  pageStepOf,
  passkeyNamesLine,
  pointerOf,
  readGuide,
  readGuideFacts,
  resumeGuide,
  STEP_NAMES,
  startGuide,
  stepHref,
  twinRoutes,
} from "./guide.js";
import { REFERENCE_PAYOUT_PROPOSAL, REFERENCE_TREASURY } from "./reference.js";
import { fakePool, memoryStore, testApp } from "./test-support.js";

const NETWORK = "testnet";
const T = REFERENCE_TREASURY as string;
const P1 = "ab".repeat(32);
const P2 = "cd".repeat(32);

const own = (extra: Partial<GuideRecord> = {}): GuideRecord => ({
  network: NETWORK,
  mode: "own",
  active: true,
  treasury: T,
  startedAt: 1,
  updatedAt: 1,
  ...extra,
});

const facts = (f: Partial<GuideFacts> = {}): GuideFacts => ({
  treasury: "finished",
  funded: true,
  proposals: [],
  ...f,
});

const listed = (id: string, status: string, number = 1): ListedProposal => ({ id, status, number });

// ------------------------------------------------------------------ the derivation, every state

test("a record with no treasury is at step 3, whatever the facts say", () => {
  assert.equal(deriveGuideStep(undefined, facts()).step, 3);
  assert.equal(deriveGuideStep(own({ treasury: undefined }), facts()).step, 3);
});

test("the step comes from the facts: every state of the chain and the pool", () => {
  const cases: [string, GuideRecord, GuideFacts, number | undefined][] = [
    ["the chain has no such treasury (a stale record)", own(), facts({ treasury: "absent" }), 3],
    ["the setup rule is still in place", own(), facts({ treasury: "unfinished" }), 3],
    ["the chain could not be read", own(), facts({ treasury: "unread", why: "x" }), undefined],
    ["finished, no balance, no payout", own(), facts({ funded: false }), 4],
    ["finished, funded, no payout", own(), facts({ funded: true }), 5],
    [
      "a payout is collecting",
      own({ proposal: P1 }),
      facts({ proposals: [listed(P1, "collecting")] }),
      6,
    ],
    ["a payout is ready", own({ proposal: P1 }), facts({ proposals: [listed(P1, "ready")] }), 6],
    ["a payout ran", own({ proposal: P1 }), facts({ proposals: [listed(P1, "executed")] }), 7],
    [
      "a payout ran and the balance is back at zero",
      own({ proposal: P1 }),
      facts({ funded: false, proposals: [listed(P1, "executed")] }),
      7,
    ],
    [
      "the payout the record names expired and nothing else is listed: propose again",
      own({ proposal: P1 }),
      facts({ proposals: [listed(P1, "expired")] }),
      5,
    ],
    [
      "the payout the record names is not listed, another one is waiting",
      own({ proposal: P1 }),
      facts({ proposals: [listed(P2, "collecting", 2)] }),
      6,
    ],
    [
      "the pool could not be read, the balance is zero",
      own(),
      facts({ funded: false, proposals: "unread" }),
      4,
    ],
    [
      "the pool could not be read, the balance is not zero",
      own(),
      facts({ funded: true, proposals: "unread" }),
      undefined,
    ],
    [
      "the balance could not be read and no payout is listed",
      own(),
      facts({ funded: "unread" }),
      undefined,
    ],
    [
      "the balance could not be read but a payout ran",
      own({ proposal: P1 }),
      facts({ funded: "unread", proposals: [listed(P1, "executed")] }),
      7,
    ],
  ];
  for (const [what, record, f, step] of cases) {
    assert.equal(deriveGuideStep(record, f).step, step, what);
  }
});

test("a stale record is said to be stale and never put at a step the facts do not support", () => {
  // The record claims a proposal and a treasury; the chain has no such treasury.
  const stale = deriveGuideStep(own({ proposal: P1 }), facts({ treasury: "absent" }));
  assert.equal(stale.step, 3);
  assert.match(stale.stale ?? "", /does not have/);
  // The record names a payout that ran; the pool lists none of it: not step 7.
  const unlisted = deriveGuideStep(own({ proposal: P1 }), facts({ proposals: [] }));
  assert.equal(unlisted.step, 5);
  assert.equal(unlisted.proposal, undefined);
  // The step the record would have said (the one the browser last showed) is never read at all.
  const hinted = { ...own(), step: 7 } as unknown as GuideRecord;
  assert.equal(deriveGuideStep(hinted, facts({ funded: false })).step, 4);
});

test("a read that failed claims no step and says why", () => {
  const d = deriveGuideStep(own(), facts({ treasury: "unread", why: "Horizon answered 500" }));
  assert.equal(d.step, undefined);
  assert.match(d.because, /Horizon answered 500/);
  assert.match(d.because, /no step is claimed/);
});

test("the facts are read only for a record that names a treasury, and a failed read is unread with its reason", async () => {
  let asked = 0;
  const reads: GuideReads = {
    treasury: async () => {
      asked += 1;
      return "finished";
    },
    funded: async () => {
      asked += 1;
      throw new Error("the node did not answer");
    },
    proposals: async () => {
      asked += 1;
      return [listed(P1, "ready")];
    },
  };
  const none = await readGuideFacts(reads, own({ treasury: undefined }));
  assert.equal(asked, 0);
  assert.equal(none.treasury, "unread");
  const some = await readGuideFacts(reads, own());
  assert.equal(some.treasury, "finished");
  assert.equal(some.funded, "unread");
  assert.deepEqual(some.proposals, [listed(P1, "ready")]);
  assert.match(some.why ?? "", /did not answer/);
  const broken: GuideReads = {
    ...reads,
    treasury: async () => {
      throw new Error("Horizon is down");
    },
  };
  const down = await readGuideFacts(broken, own());
  assert.equal(down.treasury, "unread");
  assert.match(down.why ?? "", /Horizon is down/);
});

test("the end of the route says the books prove it only when they did", () => {
  const end = { sentence: "Send 1.5 XLM to GD3D.", approvals: 2, transactions: [] };
  assert.match(endSentence(end, T, true), /and the books prove it\.$/);
  assert.doesNotMatch(endSentence(end, T, false), /books prove it/);
  assert.match(endSentence(end, T, false), /not proved yet/);
  assert.match(endSentence({ ...end, approvals: 1 }, T, true), /1 signer,/);
});

// ------------------------------------------------------------------ the record

test("the record starts, notes, leaves and resumes, and keeps only public data", () => {
  const store = memoryStore();
  assert.equal(readGuide(store, NETWORK), undefined);
  const started = startGuide(store, NETWORK, "own", 10);
  assert.equal(started?.active, true);
  assert.equal(started?.mode, "own");
  assert.equal(noteGuide(store, NETWORK, { treasury: T }, 11), true);
  assert.equal(
    noteGuide(store, NETWORK, { proposal: P1, txs: [{ what: "deploy", hash: P2 }] }, 12),
    true,
  );
  const noted = readGuide(store, NETWORK);
  assert.equal(noted?.treasury, T);
  assert.equal(noted?.proposal, P1);
  assert.deepEqual(noted?.txs, [{ what: "deploy", hash: P2 }]);
  // Leaving removes the bar and keeps everything done.
  assert.equal(leaveGuide(store, NETWORK, 13)?.active, false);
  assert.equal(readGuide(store, NETWORK)?.treasury, T);
  // A guide that was left takes no notes: a creation made later is not the guide's.
  assert.equal(noteGuide(store, NETWORK, { proposal: P2 }, 14), false);
  assert.equal(readGuide(store, NETWORK)?.proposal, P1);
  // Resuming brings the bar back with everything it kept.
  const back = resumeGuide(store, NETWORK, 15);
  assert.equal(back?.active, true);
  assert.equal(back?.treasury, T);
  // Starting a new route begins from nothing.
  const fresh = startGuide(store, NETWORK, "own", 16);
  assert.equal(fresh?.treasury, undefined);
  // No secret field can be stored: the record has no place for one, and what is read back is a fixed set.
  const raw = JSON.parse(store.getItem(GUIDE_KEY) ?? "{}");
  assert.deepEqual(
    Object.keys(raw[NETWORK]).sort(),
    ["active", "mode", "network", "startedAt", "updatedAt"].sort(),
  );
});

test("a record that was changed by hand or kept by a mistake is not believed", () => {
  const store = memoryStore();
  store.setItem(
    GUIDE_KEY,
    JSON.stringify({
      testnet: {
        network: "testnet",
        mode: "own",
        active: true,
        startedAt: 1,
        updatedAt: 1,
        treasury: "not an address",
        proposal: "short",
        txs: [
          { what: "x", hash: "nope" },
          { what: "y", hash: P1 },
        ],
        secret: "S".repeat(56),
      },
      mainnet: { network: "testnet", mode: "own", active: true, startedAt: 1, updatedAt: 1 },
      futurenet: { network: "futurenet", mode: "other", active: true, startedAt: 1, updatedAt: 1 },
    }),
  );
  const r = readGuide(store, "testnet");
  assert.equal(r?.treasury, undefined);
  assert.equal(r?.proposal, undefined);
  assert.deepEqual(r?.txs, [{ what: "y", hash: P1 }]);
  assert.equal("secret" in (r ?? {}), false);
  assert.equal(readGuide(store, "mainnet"), undefined);
  assert.equal(readGuide(store, "futurenet"), undefined);
  assert.equal(readGuide(memoryStore(), "testnet"), undefined);
  const junk = memoryStore();
  junk.setItem(GUIDE_KEY, "{not json");
  assert.equal(readGuide(junk, "testnet"), undefined);
  assert.equal(readGuide(undefined, "testnet"), undefined);
});

test("the read-only walk keeps what an own route held and takes no notes of its own", () => {
  const store = memoryStore();
  startGuide(store, NETWORK, "own", 1);
  noteGuide(store, NETWORK, { treasury: T }, 2);
  const twin = startGuide(store, NETWORK, "twin", 3);
  assert.equal(twin?.mode, "twin");
  assert.equal(twin?.treasury, T);
  assert.equal(noteGuide(store, NETWORK, { proposal: P1 }, 4), false);
  assert.equal(readGuide(store, NETWORK)?.proposal, undefined);
});

// ------------------------------------------------------------------ no faucet without a press

/** Run something with the network recorded, and say what was asked. */
async function recorded(run: () => Promise<void> | void): Promise<{ url: string; body: string }[]> {
  const asked: { url: string; body: string }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), body: typeof init?.body === "string" ? init.body : "" });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
}

test("nothing the guide does by itself reaches the faucet: starting, noting, leaving, resuming and reading the facts", async () => {
  const store = memoryStore();
  // An app with no node of its own (nothing here is sent to the test network); the balance read goes
  // through the global fetch, which is recorded.
  const app = testApp(fakePool({}), {});
  const asked = await recorded(async () => {
    startGuide(store, NETWORK, "own", 1);
    noteGuide(store, NETWORK, { treasury: T }, 2);
    const record = readGuide(store, NETWORK);
    // The reads of a real app, with a pool that has nothing and a node that cannot be reached.
    await guideReadsOf(app)
      .funded(T)
      .catch(() => undefined);
    const facts = await readGuideFacts(guideReadsOf(app), record);
    deriveGuideStep(record, facts);
    leaveGuide(store, NETWORK, 3);
    resumeGuide(store, NETWORK, 4);
    startGuide(store, NETWORK, "twin", 5);
    stepHref(4, record);
  });
  assert.deepEqual(
    asked.filter((a) => /friendbot|faucet/i.test(a.url)),
    [],
    "the faucet was asked",
  );
  // Whatever was asked of the node is a read.
  for (const a of asked) {
    if (a.body === "") continue;
    const call = JSON.parse(a.body) as { method?: string };
    assert.match(call.method ?? "", /^(get|simulate)/, `${a.url} was sent ${call.method}`);
  }
});

test("a page that is not the step's page says Next, with the step's name as the link, and never that a step is done on another page", () => {
  const next = nextStepWords(4, "/treasury/CT");
  assert.deepEqual(next, { lead: "Next: ", name: STEP_NAMES[4], href: "/treasury/CT" });
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const bar = readFileSync(`${here.replace("/data/", "/pages/")}guide.tsx`, "utf8");
  assert.doesNotMatch(bar, /is done on another page|Go there|Your next step is/);
  // The bar takes its one next action from one place, and offers no second one of its own.
  assert.match(bar, /const next = nextOf\(\{/);
  assert.equal(bar.match(/nextOf\(/g)?.length, 1);
  assert.doesNotMatch(bar, /ownBefore|twinNext|guide-before|guide-goto/);
});

test("every step of both walks offers exactly one next step, and it is the right one", () => {
  const mine = `C${"B".repeat(55)}`;
  const one = (
    mode: "own" | "twin",
    path: string,
    search: string,
    truth: 1 | 2 | 3 | 4 | 5 | 6 | 7 | undefined,
    record: GuideRecord | undefined,
    proposal?: string,
  ): NextAction =>
    nextOf({
      mode,
      page: pageStepOf(mode, path, search, truth),
      path,
      truth,
      record,
      proposal,
    });
  const goes = (a: NextAction): string =>
    a.kind === "go" ? `${a.role} ${a.label} -> ${a.href}` : `${a.kind}`;

  // The own walk, in the order a visitor makes it. Before a treasury exists the first two steps lead on in order.
  const fresh = own({ treasury: undefined });
  const made = own({ treasury: mine });
  const ownWalk: Array<[string, NextAction, string]> = [
    ["step 1", one("own", "/", "", 3, fresh), `next Next: ${STEP_NAMES[2]} -> /treasury/${T}`],
    [
      "step 2",
      one("own", `/treasury/${T}`, "", 3, fresh),
      `next Next: ${STEP_NAMES[3]} -> /create`,
    ],
    [
      "step 2, the payout",
      one("own", `/proposal/${REFERENCE_PAYOUT_PROPOSAL}`, "", 3, fresh),
      `next Next: ${STEP_NAMES[3]} -> /create`,
    ],
    ["step 3", one("own", "/create", "", 3, fresh), "here"],
    [
      "step 4 from the creation page",
      one("own", "/create", "", 4, made),
      `next Next: ${STEP_NAMES[4]} -> /treasury/${mine}`,
    ],
    ["step 4", one("own", `/treasury/${mine}`, "", 4, made), "here"],
    [
      "step 5 from the treasury",
      one("own", `/treasury/${mine}`, "", 5, made),
      `next Next: ${STEP_NAMES[5]} -> /propose/${mine}`,
    ],
    ["step 5", one("own", `/propose/${mine}`, "", 5, made), "here"],
    [
      "step 6 from the proposing page",
      one("own", `/propose/${mine}`, "", 6, made, P1),
      `next Next: ${STEP_NAMES[6]} -> /proposal/${P1}`,
    ],
    ["step 6", one("own", `/proposal/${P1}`, "", 6, made, P1), "here"],
    [
      "step 7 from the payout",
      one("own", `/proposal/${P1}`, "", 7, made, P1),
      `next Next: ${STEP_NAMES[7]} -> /treasury/${mine}?step=7`,
    ],
    [
      "step 7, the books",
      one("own", `/treasury/${mine}`, "?step=7", 7, made, P1),
      "next Next: Check the payout's id -> /verify?step=7",
    ],
    [
      "step 7, Verify",
      one("own", "/verify", "?step=7", 7, made, P1),
      `preview-govern Next: ${PREVIEW_GOVERN} -> /govern/${mine}`,
    ],
    [
      "the governance preview",
      one("own", `/govern/${mine}`, "", 7, made, P1),
      `preview-order Next: ${PREVIEW_ORDER} -> /treasury/${mine}?step=orders`,
    ],
    [
      "the standing order preview",
      one("own", `/treasury/${mine}`, "?step=orders", 7, made, P1),
      "finish",
    ],
    // A page away from the walk, and the first page come back to, point at the true step.
    [
      "another page",
      one("own", "/tokens", "", 5, made),
      `next Next: ${STEP_NAMES[5]} -> /propose/${mine}`,
    ],
    [
      "the first page later",
      one("own", "/", "", 6, made, P1),
      `next Next: ${STEP_NAMES[6]} -> /proposal/${P1}`,
    ],
    // A read that failed offers to read again, never a guessed step.
    ["unread", one("own", `/treasury/${mine}`, "", undefined, made), "wait"],
  ];
  for (const [where, action, want] of ownWalk)
    assert.equal(goes(action), want, `own walk, ${where}`);
  // On the page that does a step, the bar says what to do there in words.
  const onCreate = one("own", "/create", "", 3, fresh);
  assert.ok(onCreate.kind === "here" && /press Create/.test(onCreate.text));

  // The read-only walk: 1, 2 (the treasury, then its payout), 7 (the books, then Verify), the two previews, the end.
  const twin = own({ mode: "twin", treasury: undefined });
  const twinWalk: Array<[string, NextAction, string]> = [
    [
      "step 1",
      one("twin", "/", "", undefined, twin),
      `twin-next Next: ${STEP_NAMES[2]} -> /treasury/${T}`,
    ],
    [
      "step 2",
      one("twin", `/treasury/${T}`, "", undefined, twin),
      `twin-next Next: ${STEP_NAMES[7]} -> /treasury/${T}?step=7`,
    ],
    [
      "step 2, the payout",
      one("twin", `/proposal/${REFERENCE_PAYOUT_PROPOSAL}`, "", undefined, twin),
      `twin-next Next: ${STEP_NAMES[7]} -> /treasury/${T}?step=7`,
    ],
    [
      "step 7",
      one("twin", `/treasury/${T}`, "?step=7", undefined, twin),
      "twin-next Next: Check the payout's id -> /verify?step=7",
    ],
    [
      "step 7, Verify",
      one("twin", "/verify", "?step=7", undefined, twin),
      `preview-govern Next: ${PREVIEW_GOVERN} -> /govern/${T}`,
    ],
    [
      "the governance preview",
      one("twin", `/govern/${T}`, "", undefined, twin),
      `preview-order Next: ${PREVIEW_ORDER} -> /treasury/${T}?step=orders`,
    ],
    [
      "the standing order preview",
      one("twin", `/treasury/${T}`, "?step=orders", undefined, twin),
      "finish",
    ],
    [
      "a page outside the walk",
      one("twin", "/create", "", undefined, twin),
      "twin-next Back to the walk -> /",
    ],
  ];
  for (const [where, action, want] of twinWalk)
    assert.equal(goes(action), want, `read-only walk, ${where}`);
  // Every page the read-only walk links is one that only reads.
  const reads = new Set(twinRoutes().map((r) => r.split("?")[0]));
  for (const [, action] of twinWalk)
    if (action.kind === "go") assert.ok(reads.has(action.href.split("?")[0]), action.href);
});

test("a read made before a change is never shown as the present", () => {
  const before = { generation: 1, value: { step: 3 } };
  assert.equal(derivedNow(before, 1), before.value);
  assert.equal(derivedNow(before, 2), undefined, "the creation finished after this read");
  assert.equal(derivedNow(undefined, 2), undefined);
  // The bar takes its step through this rule and not from the last read it happened to hold.
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const bar = readFileSync(`${here.replace("/data/", "/pages/")}guide.tsx`, "utf8");
  assert.match(bar, /const derived = derivedNow\(read, tick\)/);
  assert.match(bar, /setRead\(\{ generation, value: deriveGuideStep\(record, facts\) \}\)/);
});

test("the creation page is one page: the one-press button and the suggested limit do not depend on how it was reached", () => {
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const page = readFileSync(`${here.replace("/data/", "/pages/")}create.tsx`, "utf8");
  assert.doesNotMatch(page, /\bguided\b/, "no control of the page is conditional on the guide");
  assert.match(page, /limit: GUIDE_LIMIT,/);
  assert.match(page, /data-testid="guide-make-passkeys"/);
  assert.match(page, /makePasskeysLabel\(GUIDE_PASSKEY_NAMES\.length\)/);
  // A press that stops part way says so: the message is set after the signers are, because setting
  // the signers clears the page's message.
  const press = page.slice(page.indexOf("async function makeNamedPasskeys"));
  const stopAt = press.indexOf('if (problem !== "") say(problem, "passkeys")');
  const signersAt = press.indexOf('edit(\n        "signers"');
  assert.ok(
    signersAt > 0 && stopAt > signersAt,
    "the stop is said after the signers are set, or setting them wipes it",
  );
});

test("the one press makes three people and a backup, whose plan defaults are 3 of 4 for governance and 2 of 4 for payouts with no lockout warning", () => {
  assert.deepEqual(GUIDE_PASSKEY_NAMES, ["laptop one", "laptop two", "laptop three", "backup"]);
  assert.equal(
    makePasskeysLabel(GUIDE_PASSKEY_NAMES.length),
    "Make 4 passkeys on this device (4 passkey prompts)",
  );
  assert.equal(
    passkeyNamesLine(GUIDE_PASSKEY_NAMES),
    'Named "laptop one", "laptop two", "laptop three" and "backup", added below as your signers: three people and a backup.',
  );
  assert.deepEqual(defaultThresholds(GUIDE_PASSKEY_NAMES.length), { payout: 2, governance: 3 });
  // The plan's lockout warning is for a team of three only.
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const plan = readFileSync(
    `${here.replace("/web/src/data/", "/core/src/accounts/")}create-plan.ts`,
    "utf8",
  );
  assert.match(plan, /if \(n === 3\) \{\s+findings\.push\(\{\s+code: "three-signers"/);
});

test("the guide's own files hold no way to the faucet or to a key", () => {
  // The faucet is reached only by the buttons of the pages, each pressed by the person: the files of
  // the guide (its data and its bar) name none of the functions that ask for it or hold a key.
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const files = [`${here}guide.ts`, `${here.replace("/data/", "/pages/")}guide.tsx`];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const word of [
      /friendbot/i,
      /fundFromFriendbot/,
      /fundTreasury/,
      /fundCreator/,
      /fundSteps/,
      /Keypair/,
      /\.sign\(/,
      /secret/i,
    ]) {
      assert.doesNotMatch(text.replace(/never a key|holds no key|secret field/g, ""), word, file);
    }
  }
});

// ------------------------------------------------------------------ the read-only walk sends nothing

test("the read-only walk goes only to pages that read: the first page, the reference treasury, its payout and the governance preview", () => {
  const routes = twinRoutes();
  assert.ok(routes.length >= 5);
  for (const r of routes) {
    const path = r.split("?")[0] as string;
    const ok =
      path === "/" ||
      path === "/verify" ||
      path === `/treasury/${T}` ||
      path === `/proposal/${REFERENCE_PAYOUT_PROPOSAL}` ||
      path === `/govern/${T}`;
    assert.ok(ok, `${r} is not a page of the read-only walk`);
    assert.doesNotMatch(path, /^\/(create|propose|rent|tokens|passkey|inspect)/);
  }
});

test("in the read-only walk no page of the own route is a step, and the walk reads nothing of its own", async () => {
  for (const path of [
    "/create",
    `/propose/${T}`,
    `/proposal/${P1}`,
    `/treasury/C${"A".repeat(55)}`,
  ]) {
    assert.equal(pageStepOf("twin", path, "", 5).kind, "none", path);
  }
  assert.deepEqual(pageStepOf("twin", "/", "", undefined), { kind: "step", step: 1 });
  assert.deepEqual(pageStepOf("twin", `/treasury/${T}`, "", undefined), { kind: "step", step: 2 });
  assert.deepEqual(pageStepOf("twin", `/treasury/${T}`, "?step=7", undefined), {
    kind: "step",
    step: 7,
  });
  assert.equal(pageStepOf("twin", `/govern/${T}`, "", undefined).kind, "preview");
  assert.equal(pageStepOf("twin", `/treasury/${T}`, "?step=orders", undefined).kind, "preview");
  // A twin record names no treasury, so the facts are never read for it.
  let asked = 0;
  const reads: GuideReads = {
    treasury: async () => {
      asked += 1;
      return "finished";
    },
    funded: async () => {
      asked += 1;
      return true;
    },
    proposals: async () => {
      asked += 1;
      return [];
    },
  };
  const store = memoryStore();
  const twin = startGuide(store, NETWORK, "twin", 1);
  await readGuideFacts(reads, twin);
  assert.equal(asked, 0);
  // And the guide's data layer sends no request that writes, while starting the walk and reading its record.
  const asks = await recorded(async () => {
    startGuide(store, NETWORK, "twin", 2);
    await readGuideFacts(guideReadsOf(testApp(fakePool({}), {})), readGuide(store, NETWORK));
  });
  assert.deepEqual(
    asks.filter((a) => a.body !== "" && !/^\{"jsonrpc"/.test(a.body)),
    [],
  );
  assert.equal(asks.length, 0, "the read-only walk asked something of the network by itself");
});

test("on the own route the pages of the route are the true step, and a step named in the address wins", () => {
  assert.deepEqual(pageStepOf("own", "/create", "", 3), { kind: "step", step: 3 });
  assert.deepEqual(pageStepOf("own", `/propose/${T}`, "", 5), { kind: "step", step: 5 });
  assert.deepEqual(pageStepOf("own", `/treasury/${T}`, "?step=7", 4), { kind: "step", step: 7 });
  assert.equal(pageStepOf("own", "/create", "", undefined).kind, "none");
  assert.equal(pageStepOf("own", "/tokens", "", 5).kind, "none");
  assert.deepEqual(pageStepOf("own", "/", "", 5), { kind: "step", step: 1 });
});

test("on an executed proposal's page the bar names step 7 and links to the books, the one page that does it", () => {
  const mine = `C${"A".repeat(55)}`;
  const record = own({ treasury: mine });
  const path = `/proposal/${P1}`;
  const page = pageStepOf("own", path, "", 7);
  assert.deepEqual(page, { kind: "step", step: 7 });
  assert.deepEqual(pointerOf(7, page, record, path, P1), {
    kind: "go",
    step: 7,
    href: `/treasury/${mine}?step=7`,
    sameStep: true,
  });
  // On the books themselves the bar says what to do there and points nowhere.
  const books = `/treasury/${mine}`;
  assert.deepEqual(pointerOf(7, pageStepOf("own", books, "", 7), record, books, P1), {
    kind: "here",
    step: 7,
  });
  // A page that names another step still points at the true one.
  assert.deepEqual(
    pointerOf(4, pageStepOf("own", "/create", "", 3), record, "/create", undefined),
    {
      kind: "go",
      step: 4,
      href: `/treasury/${mine}`,
      sameStep: false,
    },
  );
  assert.deepEqual(pointerOf(undefined, page, record, path, undefined), { kind: "none" });
});

test("a move that changes only the query changes the step the bar names, and the bar reads the query through the router", () => {
  const books = `/treasury/${T}`;
  assert.deepEqual(pageStepOf("twin", books, "", undefined), { kind: "step", step: 2 });
  assert.deepEqual(pageStepOf("twin", books, "?step=7", undefined), { kind: "step", step: 7 });
  assert.equal(pageStepOf("twin", books, "?step=orders", undefined).kind, "preview");
  assert.deepEqual(pageStepOf("twin", "/", "?step=7", undefined), { kind: "step", step: 7 });
  assert.deepEqual(pageStepOf("twin", "/verify", "", undefined), { kind: "step", step: 7 });
  // The bar must not read the address itself once per render: it has to be redrawn by the router.
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const bar = readFileSync(`${here.replace("/data/", "/pages/")}guide.tsx`, "utf8");
  assert.doesNotMatch(bar, /window\.location\.search/);
  assert.match(bar, /useSearch\(\)/);
  const router = readFileSync(`${here.replace("/data/", "/")}router.tsx`, "utf8");
  assert.match(router, /export const useSearch[\s\S]*useSyncExternalStore\(\s*subscribe/);
});

test("the read-only walk's first step names the button by its name, not by where it is", () => {
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const bar = readFileSync(`${here.replace("/data/", "/pages/")}guide.tsx`, "utf8");
  const words = readFileSync(`${here}guide.ts`, "utf8");
  assert.match(words, /Press "Now let the pool lie" and watch/);
  assert.doesNotMatch(bar + words, /Now let the pool lie" above/);
});
