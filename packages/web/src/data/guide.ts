import {
  bootstrapHeldOutside,
  ContractNotFound,
  fetchContractWasmHash,
  jsonRpc,
  readAccountRules,
  readSmartBalances,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import { explorerTx } from "./links.js";
import type { ListStore } from "./passkey.js";
import { loadProposal } from "./proposal.js";
import { REFERENCE_PAYOUT_PROPOSAL, REFERENCE_TREASURY } from "./reference.js";
import { failureText, short } from "./text.js";

/**
 * The guided route: a step bar over the real pages. This file holds what the route knows (its
 * seven steps, what each says is real, the small public record this browser keeps) and how the true
 * step is worked out. It holds no key and asks nothing of the faucet: the faucet is reached only by
 * the buttons of the pages themselves, each pressed by the person.
 */

export const STEP_COUNT = 7;
export type Step = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export const STEP_NAMES: Readonly<Record<Step, string>> = {
  1: "See the claim",
  2: "Look at a real treasury",
  3: "Make your own",
  4: "Fund it",
  5: "Propose a payout",
  6: "Approve and run",
  7: "See the books prove it",
};

/** What each step is and what is real at it, one plain sentence, shown in the bar. */
export const STEP_HONESTY: Readonly<Record<Step, string>> = {
  1: 'Press "Now let the pool lie" and watch your device refuse a payout the pool changed; nothing is signed or sent.',
  2: "The example treasury on the test network, with its real history; here you can only read it.",
  3: "Test network only: your four passkeys (three people and a backup) stay on this device, and each button says what it will ask for before you press it.",
  4: "Test coins are free and worth nothing; the button asks the faucet twice, and only when you press it.",
  5: "The pool, our server, keeps the proposal but cannot sign it; posting it takes one passkey prompt.",
  6: "Two passkeys approve; the page's own fee key pays the network fee, and holds and signs nothing for the treasury.",
  7: "The opening balance plus every payment in and out equals the balance Stellar reports.",
};

/** What the route costs, said where it starts. */
export const GUIDE_COST_LINE =
  "7 steps, about 8 minutes, 4 requests for free test coins, test network only.";

/** The read-only walk on the example treasury, for a device that cannot make a passkey: its first step. */
export const TWIN_LINE =
  "You are reading the example treasury's real history, so nothing is sent and the faucet is not asked.";

/** The names of the previews offered after the books, in both walks. */
export const PREVIEW_GOVERN = "Preview a governance change";
export const PREVIEW_ORDER = "Preview a standing order";

// ------------------------------------------------------------------ the browser's record

/** What this browser keeps about a guided route: public data only, never a key. */
export interface GuideRecord {
  readonly network: string;
  /** "own": a treasury made by the visitor; "twin": the read-only walk on the reference treasury. */
  readonly mode: "own" | "twin";
  /** The bar is shown while this is true; leaving the guide sets it false and keeps the rest. */
  readonly active: boolean;
  /** The treasury this guide made, once its account exists. A hint only: the chain says what is true. */
  readonly treasury?: string;
  /** The payout proposal this guide posted. A hint only: the pool says what is true. */
  readonly proposal?: string;
  /** Transactions of the creation, kept for the end of the route: public hashes. */
  readonly txs?: readonly { readonly what: string; readonly hash: string }[];
  readonly startedAt: number;
  readonly updatedAt: number;
}

export const GUIDE_KEY = "motion-carried.guide";

const isHash = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

function readAll(store: ListStore): Record<string, GuideRecord> {
  let raw: unknown;
  try {
    raw = JSON.parse(store.getItem(GUIDE_KEY) ?? "{}");
  } catch {
    return {};
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, GuideRecord> = {};
  for (const [network, r] of Object.entries(raw as Record<string, Partial<GuideRecord>>)) {
    if (
      !r ||
      r.network !== network ||
      (r.mode !== "own" && r.mode !== "twin") ||
      typeof r.active !== "boolean" ||
      typeof r.startedAt !== "number" ||
      typeof r.updatedAt !== "number"
    ) {
      continue;
    }
    out[network] = {
      network,
      mode: r.mode,
      active: r.active,
      ...(typeof r.treasury === "string" && /^C[A-Z2-7]{55}$/.test(r.treasury)
        ? { treasury: r.treasury }
        : {}),
      ...(isHash(r.proposal) ? { proposal: r.proposal } : {}),
      ...(Array.isArray(r.txs)
        ? {
            txs: r.txs
              .filter(
                (t): t is { what: string; hash: string } =>
                  typeof t?.what === "string" && isHash(t?.hash),
              )
              .slice(0, 20),
          }
        : {}),
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
    };
  }
  return out;
}

function write(store: ListStore, all: Record<string, GuideRecord>): boolean {
  try {
    store.setItem(GUIDE_KEY, JSON.stringify(all));
    return true;
  } catch {
    // Storage is a convenience: the guide goes on from the chain without it.
    return false;
  }
}

/** The guide this browser keeps for a network, if any. */
export const readGuide = (
  store: ListStore | undefined,
  network: string,
): GuideRecord | undefined => (store === undefined ? undefined : readAll(store)[network]);

/**
 * Begin a guide. "own" starts a new one (the previous treasury of an earlier guide stays where it
 * is, in the creation record); "twin" turns the bar on for the read-only walk and keeps what an own
 * guide held, so it can be carried on after.
 */
export function startGuide(
  store: ListStore | undefined,
  network: string,
  mode: "own" | "twin",
  now: number,
): GuideRecord | undefined {
  if (store === undefined) return undefined;
  const all = readAll(store);
  const before = all[network];
  const record: GuideRecord =
    mode === "twin" && before
      ? { ...before, mode: "twin", active: true, updatedAt: now }
      : { network, mode, active: true, startedAt: now, updatedAt: now };
  all[network] = record;
  write(store, all);
  return record;
}

/** Carry on an earlier own guide: the bar comes back, everything it kept stays. */
export function resumeGuide(
  store: ListStore | undefined,
  network: string,
  now: number,
): GuideRecord | undefined {
  if (store === undefined) return undefined;
  const all = readAll(store);
  const before = all[network];
  if (!before) return undefined;
  const record: GuideRecord = { ...before, mode: "own", active: true, updatedAt: now };
  all[network] = record;
  write(store, all);
  return record;
}

/** Leave the guide: the bar goes, and what was made and kept stays. */
export function leaveGuide(
  store: ListStore | undefined,
  network: string,
  now: number,
): GuideRecord | undefined {
  if (store === undefined) return undefined;
  const all = readAll(store);
  const before = all[network];
  if (!before) return undefined;
  const record: GuideRecord = { ...before, active: false, updatedAt: now };
  all[network] = record;
  write(store, all);
  return record;
}

/**
 * Note something the route made (the treasury, the proposal, creation transactions). Only a guide
 * that is on takes notes: a creation made without the guide leaves it alone. Returns whether a note
 * was kept.
 */
export function noteGuide(
  store: ListStore | undefined,
  network: string,
  change: Partial<Pick<GuideRecord, "treasury" | "proposal" | "txs">>,
  now: number,
): boolean {
  if (store === undefined) return false;
  const all = readAll(store);
  const before = all[network];
  if (!before?.active || before.mode !== "own") return false;
  all[network] = { ...before, ...change, updatedAt: now };
  return write(store, all);
}

/**
 * Add transactions the route made to what it already kept (the funding's, after the creation's),
 * each once, the newest twenty. Only a guide that is on takes them. Returns whether any was kept.
 */
export function addGuideTransactions(
  store: ListStore | undefined,
  network: string,
  txs: readonly { readonly what: string; readonly hash: string }[],
  now: number,
): boolean {
  if (store === undefined || txs.length === 0) return false;
  const before = readAll(store)[network];
  if (!before?.active || before.mode !== "own") return false;
  const have = before.txs ?? [];
  const merged = [...have, ...txs.filter((t) => !have.some((h) => h.hash === t.hash))];
  return noteGuide(store, network, { txs: merged.slice(-20) }, now);
}

/** Tell the bar that something it shows may have changed (a creation landed, a proposal was posted). */
export const GUIDE_EVENT = "motion-carried:guide";
export function announceGuide(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(GUIDE_EVENT));
}

// ------------------------------------------------------------------ the true step

/** What the chain and the pool show about a guide's treasury. A read that failed is "unread", never a guess. */
export type TreasuryFact = "absent" | "unfinished" | "finished" | "unread";

export interface ListedProposal {
  readonly id: string;
  readonly status: string;
  readonly number?: number;
}

export interface GuideFacts {
  readonly treasury: TreasuryFact;
  readonly funded: boolean | "unread";
  /** The treasury's proposals as the pool lists them, newest first. */
  readonly proposals: readonly ListedProposal[] | "unread";
  /** Why a read was "unread", in a sentence. */
  readonly why?: string;
}

export type Derived =
  | {
      readonly step: Step;
      /** One sentence on why this is the step. */
      readonly because: string;
      /** The proposal the step is about (steps 6 and 7). */
      readonly proposal?: string;
      /** The record names something the chain or the pool does not show. */
      readonly stale?: string;
    }
  | {
      readonly step: undefined;
      readonly because: string;
      readonly proposal?: undefined;
      readonly stale?: undefined;
    };

/** Statuses of a proposal that still wait for approvals or a send. */
const WAITING = new Set(["draft", "collecting", "ready", "executing", "partially-executed"]);

/**
 * The step a guide is truly at, from the record's hints and what the chain and the pool show. The
 * record only names which treasury to look at; every step from 3 on is decided by the facts, so a
 * stale record (a treasury the chain no longer has, a proposal the pool no longer lists) can never
 * put the person at a step the facts do not support, and a read that failed claims no step at all.
 *
 * | treasury        | funded  | proposals                         | step |
 * | none in record  |         |                                   | 3    |
 * | absent          |         |                                   | 3 (stale) |
 * | unread          |         |                                   | none |
 * | unfinished      |         |                                   | 3    |
 * | finished        | false   | none waiting or executed          | 4    |
 * | finished        | true    | none waiting or executed          | 5    |
 * | finished        | any     | one waiting                       | 6    |
 * | finished        | any     | one executed                      | 7    |
 * | finished        | unread  | none waiting or executed          | none |
 * | finished        | any     | unread                            | 4 if unfunded, else none |
 */
export function deriveGuideStep(record: GuideRecord | undefined, facts: GuideFacts): Derived {
  const treasury = record?.treasury;
  if (treasury === undefined) {
    return { step: 3, because: "No treasury has been made by this guide yet." };
  }
  const named = short(treasury);
  if (facts.treasury === "unread") {
    return {
      step: undefined,
      because: `This browser remembers ${named}..., but the chain could not be read${facts.why ? ` (${facts.why})` : ""}, so no step is claimed.`,
    };
  }
  if (facts.treasury === "absent") {
    return {
      step: 3,
      because: `This browser remembers ${named}..., but the chain has no contract there (a test network reset, or another network).`,
      stale: `The record names ${named}..., which the chain does not have. Start again to make a new treasury.`,
    };
  }
  if (facts.treasury === "unfinished") {
    return {
      step: 3,
      because: `${named}... exists but its creation is not finished: the setup rule is still in place.`,
    };
  }
  const listed = facts.proposals;
  if (listed !== "unread") {
    // The proposal this guide posted when the pool lists it and it still counts, else the newest
    // the pool lists that does; one that expired or was cancelled counts for nothing.
    const counts = (p: ListedProposal): boolean => p.status === "executed" || WAITING.has(p.status);
    const mine =
      listed.find((p) => p.id === record?.proposal && counts(p)) ?? listed.find((p) => counts(p));
    if (mine?.status === "executed") {
      return {
        step: 7,
        because: `The pool shows the payout ${short(mine.id)} as executed.`,
        proposal: mine.id,
      };
    }
    if (mine && WAITING.has(mine.status)) {
      return {
        step: 6,
        because: `The pool holds the payout ${short(mine.id)}, ${mine.status}.`,
        proposal: mine.id,
      };
    }
    if (facts.funded === "unread") {
      return {
        step: undefined,
        because: `The treasury is finished and has no payout yet, but its balance could not be read${facts.why ? ` (${facts.why})` : ""}, so no step is claimed.`,
      };
    }
    return facts.funded
      ? { step: 5, because: "The treasury is finished and funded and the pool holds no payout." }
      : { step: 4, because: "The treasury is finished and its balance is zero." };
  }
  if (facts.funded === false) {
    return {
      step: 4,
      because: "The treasury is finished and its balance is zero (the pool was not read).",
    };
  }
  return {
    step: undefined,
    because: `The pool could not be read${facts.why ? ` (${facts.why})` : ""}, so no step after funding is claimed.`,
  };
}

/** What a guide reads. The page gives it the app's own readers; a test gives it canned answers. */
export interface GuideReads {
  treasury(account: string): Promise<"absent" | "unfinished" | "finished">;
  funded(account: string): Promise<boolean>;
  proposals(account: string): Promise<readonly ListedProposal[]>;
}

/** The reads of an app: the chain through the RPC, the proposals through the pool client. Reads only. */
export function guideReadsOf(app: AppEnv): GuideReads {
  return {
    async treasury(account) {
      const rpc = app.readers.rpc;
      if (!rpc) throw new Error("this app has no Soroban RPC configured");
      try {
        await fetchContractWasmHash(rpc, account);
      } catch (e) {
        if (e instanceof ContractNotFound) return "absent";
        throw e;
      }
      const rules = await readAccountRules(
        rpc,
        app.network,
        TESTNET_POLICIES,
        account,
        TESTNET_READ_SOURCE,
      );
      return bootstrapHeldOutside(rules) === undefined ? "finished" : "unfinished";
    },
    async funded(account) {
      const url = app.network.rpcUrl;
      if (!url) throw new Error("this app has no Soroban RPC configured");
      const read = await readSmartBalances(jsonRpc(url), app.network.passphrase, account, [
        "native",
      ]);
      const native = read.balances[0];
      if (!native || native.error) throw new Error(native?.error ?? "no balance was read");
      return BigInt(native.balance) > 0n;
    },
    async proposals(account) {
      const listed = await app.client().listAll(account);
      return [...listed.items]
        .sort((a, b) => (b.number ?? 0) - (a.number ?? 0) || b.createdAt - a.createdAt)
        .map((p) => ({
          id: p.id,
          status: p.status,
          ...(p.number === undefined ? {} : { number: p.number }),
        }));
    },
  };
}

/**
 * Read what a guide's treasury shows. Reads nothing when the record names no treasury (nothing to
 * look at) or when it is the read-only walk. Never throws: a failed read is "unread" with its
 * reason.
 */
export async function readGuideFacts(
  reads: GuideReads,
  record: GuideRecord | undefined,
): Promise<GuideFacts> {
  const treasury = record?.treasury;
  if (treasury === undefined) return { treasury: "unread", funded: "unread", proposals: "unread" };
  const reasons: string[] = [];
  const attempt = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (e) {
      reasons.push(failureText(e));
      return undefined;
    }
  };
  const state = await attempt(() => reads.treasury(treasury));
  if (state === undefined) {
    return { treasury: "unread", funded: "unread", proposals: "unread", why: reasons[0] ?? "" };
  }
  if (state !== "finished") return { treasury: state, funded: "unread", proposals: "unread" };
  const [funded, proposals] = await Promise.all([
    attempt(() => reads.funded(treasury)),
    attempt(() => reads.proposals(treasury)),
  ]);
  return {
    treasury: state,
    funded: funded === undefined ? "unread" : funded,
    proposals: proposals === undefined ? "unread" : proposals,
    ...(reasons.length > 0 ? { why: reasons[0] as string } : {}),
  };
}

// ------------------------------------------------------------------ the end of the route

/** What the visitor did, read from the pool and the record: the words and the transactions behind them. */
export interface GuideEnd {
  /** What the payout does, in the proposal page's own sentence. */
  readonly sentence: string;
  /** How many signers approved it. */
  readonly approvals: number;
  /** Every transaction this browser can name, each with where to read it. */
  readonly transactions: readonly { readonly what: string; readonly href: string }[];
}

/**
 * Read the end of a route: the payout's sentence and approvals from the pool (verified there by the
 * pool client, as the proposal page does), its transactions, and the creation transactions the
 * record kept. Throws when the pool cannot give the proposal.
 */
export async function loadGuideEnd(
  app: AppEnv,
  record: GuideRecord,
  proposal: string,
): Promise<GuideEnd> {
  const read = await loadProposal(app, proposal);
  if (!read.found) throw new Error(read.message);
  const { page } = read;
  const made = (record.txs ?? []).map((t) => ({
    what: t.what,
    href: explorerTx(app.network.name, t.hash),
  }));
  const paid = page.chunks.flatMap((c) =>
    c.explorer === undefined ? [] : [{ what: `Payout, chunk ${c.number}`, href: c.explorer }],
  );
  return {
    sentence: page.sentences[0] ?? "A payout.",
    approvals: page.approvals.length,
    transactions: [...made, ...paid],
  };
}

/** The sentence at the end of the route, said only for what is true: the books clause only when they proved. */
export function endSentence(end: GuideEnd, treasury: string, booksProved: boolean): string {
  const signers = end.approvals === 1 ? "1 signer" : `${end.approvals} signers`;
  const head = `You made a treasury (${treasury}), funded it and paid out of it: ${end.sentence} It was approved by ${signers}`;
  return booksProved
    ? `${head}, and the books prove it.`
    : `${head}. The books are not proved yet: see the line above.`;
}

// ------------------------------------------------------------------ which step a page is

/** What the bar says a page is: a numbered step, a preview after the books, or nothing of the route. */
export type PageStep =
  | { readonly kind: "step"; readonly step: Step }
  | { readonly kind: "preview"; readonly which: "govern" | "orders"; readonly what: string }
  | { readonly kind: "none" };

/**
 * The step a page belongs to. The reference treasury's pages and the first page are steps 1 and 2
 * (and 7 when the route asks for it with `?step=7`), and the Verify page is step 7; in the read-only
 * walk that is all there is.
 * In the own route every other page of the route is the true step, which the caller derived.
 */
export function pageStepOf(
  mode: "own" | "twin",
  path: string,
  search: string,
  truth: Step | undefined,
): PageStep {
  const asked = new URLSearchParams(search).get("step");
  const named = asked !== null && /^[1-7]$/.test(asked) ? (Number(asked) as Step) : undefined;
  if (asked === "orders")
    return { kind: "preview", which: "orders", what: "a standing order (nothing is posted)" };
  const onReference =
    REFERENCE_TREASURY !== undefined &&
    (path === `/treasury/${REFERENCE_TREASURY}` ||
      path === `/proposal/${REFERENCE_PAYOUT_PROPOSAL}`);
  if (path === "/") return { kind: "step", step: named ?? 1 };
  // The Verify page is where step 7 ends: the payout's id checked in the form.
  if (path === "/verify") return { kind: "step", step: named ?? 7 };
  if (onReference) return { kind: "step", step: named ?? 2 };
  if (REFERENCE_TREASURY !== undefined && path === `/govern/${REFERENCE_TREASURY}`) {
    return {
      kind: "preview",
      which: "govern",
      what: "a governance change on the example treasury",
    };
  }
  if (mode === "twin") return { kind: "none" };
  // After the books, the own treasury's governance page is the walk's first preview.
  if (truth === 7 && named === undefined && path.startsWith("/govern/")) {
    return { kind: "preview", which: "govern", what: "a governance change" };
  }
  const own =
    path === "/create" ||
    path.startsWith("/create/") ||
    path.startsWith("/treasury/") ||
    path.startsWith("/propose/") ||
    path.startsWith("/proposal/") ||
    path.startsWith("/govern/");
  if (!own) return { kind: "none" };
  if (named !== undefined) return { kind: "step", step: named };
  return truth === undefined ? { kind: "none" } : { kind: "step", step: truth };
}

/** Where each step is done: whether the person is already on that page. */
export function onStepPage(
  step: Step,
  record: GuideRecord | undefined,
  path: string,
  proposal?: string,
): boolean {
  const t = record?.treasury;
  switch (step) {
    case 3:
      return path === "/create" || path.startsWith("/create/");
    case 4:
      return t !== undefined && path === `/treasury/${t}`;
    case 5:
      return t !== undefined && path === `/propose/${t}`;
    case 6:
      return proposal !== undefined && path === `/proposal/${proposal}`;
    case 7:
      return t !== undefined && path === `/treasury/${t}`;
    default:
      return false;
  }
}

/** What the bar points at: the page of the true step, a line for the page that is it, or nothing. */
export type Pointer =
  | { readonly kind: "go"; readonly step: Step; readonly href: string; readonly sameStep: boolean }
  | { readonly kind: "here"; readonly step: Step }
  | { readonly kind: "none" };

/**
 * The bar's pointer in the own route. A page that names another step than the true one points at
 * the true step. A page that names the true step but is not the page that does it (the proposal
 * page, once the payout ran, names step 7 and the books are on the treasury page) points there too,
 * so a step the bar names is always one the person can reach.
 */
export function pointerOf(
  truth: Step | undefined,
  page: PageStep,
  record: GuideRecord | undefined,
  path: string,
  proposal: string | undefined,
): Pointer {
  if (truth === undefined) return { kind: "none" };
  const href = stepHref(truth, record, proposal);
  const sameStep = page.kind === "step" && page.step === truth;
  if (!sameStep) return { kind: "go", step: truth, href, sameStep: false };
  if (onStepPage(truth, record, path, proposal)) return { kind: "here", step: truth };
  return { kind: "go", step: truth, href, sameStep: true };
}

/** The page that does the true step, for the bar's pointer. */
export function stepHref(step: Step, record: GuideRecord | undefined, proposal?: string): string {
  const t = record?.treasury;
  switch (step) {
    case 1:
      return "/";
    case 2:
      return REFERENCE_TREASURY === undefined ? "/" : `/treasury/${REFERENCE_TREASURY}`;
    case 3:
      return t === undefined ? "/create" : `/create/resume/${t}`;
    case 4:
      return t === undefined ? "/create" : `/treasury/${t}`;
    case 5:
      return t === undefined ? "/create" : `/propose/${t}`;
    case 6:
      return proposal === undefined
        ? t === undefined
          ? "/create"
          : `/treasury/${t}`
        : `/proposal/${proposal}`;
    default:
      return t === undefined ? "/create" : `/treasury/${t}?step=7`;
  }
}

/** The pages the read-only walk may send a visitor to: all of them only read. */
export function twinRoutes(): readonly string[] {
  if (REFERENCE_TREASURY === undefined) return ["/"];
  return [
    "/",
    `/treasury/${REFERENCE_TREASURY}`,
    `/treasury/${REFERENCE_TREASURY}?step=7`,
    `/proposal/${REFERENCE_PAYOUT_PROPOSAL}`,
    `/govern/${REFERENCE_TREASURY}`,
    "/verify?step=7",
  ];
}

/** True when this browser can make a passkey at all. */
export const canMakePasskeys = (): boolean =>
  typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";

/**
 * The names of the passkeys the one press makes on the creation page, however the page was reached:
 * three people and a backup, so the plan's defaults for four signers apply (governance 3 of 4,
 * payouts 2 of 4) and one lost key locks nobody out.
 */
export const GUIDE_PASSKEY_NAMES: readonly string[] = [
  "laptop one",
  "laptop two",
  "laptop three",
  "backup",
];

/** The words of the one-press button: how many passkeys it makes, and that each is a prompt of the device. */
export function makePasskeysLabel(count: number): string {
  return `Make ${count} passkeys on this device (${count} passkey prompts)`;
}

/** The line under the button: the names it gives, and what they are for. */
export function passkeyNamesLine(names: readonly string[]): string {
  const quoted = names.map((n) => `"${n}"`);
  const last = quoted.pop();
  return `Named ${quoted.join(", ")} and ${last}, added below as your signers: three people and a backup.`;
}

/** The limit the creation page suggests: 100 XLM a day, the thresholds left at their defaults. */
export const GUIDE_LIMIT = "100";

/**
 * What the bar says on a page that is not the page of the true step: where the next step is, and a
 * link to it. The step's name is the link, so the sentence never claims a step "is done on another
 * page".
 */
export function nextStepWords(
  step: Step,
  href: string,
): { readonly lead: string; readonly name: string; readonly href: string } {
  return { lead: "Next: ", name: STEP_NAMES[step], href };
}

/** What to do on the page that does the true step, one sentence. */
export const HERE: Readonly<Partial<Record<Step, string>>> = {
  3: "Make the four passkeys, check the plan, type its code and press Create.",
  4: "Press the faucet button below.",
  5: "Press the suggested payout, check it and post it.",
  6: "Approve with the next passkey on this device, then send it with the page's fee key.",
};

/** The names the bar gives the moves after the books. */
export const CHECK_ID = "Check the payout's id";
export const FINISH_WALK = "Finish the walk";

/**
 * The one thing the bar offers next. `go` is a link to the next page (its `role` names which of the
 * bar's links it is), `here` says what to do on this page, `finish` ends the walk, and `wait` asks to
 * read the chain and the pool again when they could not be read.
 */
export type NextAction =
  | {
      readonly kind: "go";
      readonly label: string;
      readonly href: string;
      readonly role: "next" | "twin-next" | "preview-govern" | "preview-order";
    }
  | { readonly kind: "here"; readonly text: string }
  | { readonly kind: "finish"; readonly label: string }
  | { readonly kind: "wait"; readonly label: string };

export interface NextInput {
  readonly mode: "own" | "twin";
  readonly page: PageStep;
  readonly path: string;
  /** The own route's true step from the facts (undefined while unread). */
  readonly truth: Step | undefined;
  readonly record: GuideRecord | undefined;
  readonly proposal: string | undefined;
}

const go = (
  label: string,
  href: string,
  role: "next" | "twin-next" | "preview-govern" | "preview-order" = "next",
): NextAction => ({ kind: "go", label, href, role });

/**
 * The bar's one next step, for every page of both walks. There is exactly one: the walk is
 * 1, 2, 3, 4, 5, 6, 7, then Verify with the payout's id, the governance preview, the standing order
 * preview and the end; the read-only walk is 1, 2 (the example treasury, then its payout), 7, Verify,
 * the two previews and the end. On the own route a page that is not the true step's points at it.
 */
export function nextOf({ mode, page, path, truth, record, proposal }: NextInput): NextAction {
  if (mode === "twin") {
    const ref = REFERENCE_TREASURY;
    if (ref === undefined) return { kind: "finish", label: FINISH_WALK };
    if (page.kind === "none") return go("Back to the walk", "/", "twin-next");
    if (page.kind === "preview") {
      return page.which === "govern"
        ? go(`Next: ${PREVIEW_ORDER}`, `/treasury/${ref}?step=orders`, "preview-order")
        : { kind: "finish", label: FINISH_WALK };
    }
    if (page.step === 1) return go(`Next: ${STEP_NAMES[2]}`, `/treasury/${ref}`, "twin-next");
    if (page.step === 7 && path === "/verify") {
      return go(`Next: ${PREVIEW_GOVERN}`, `/govern/${ref}`, "preview-govern");
    }
    if (page.step === 7) return go(`Next: ${CHECK_ID}`, "/verify?step=7", "twin-next");
    // Step 2, on the treasury or its payout (and any step the address names that the walk does not run).
    return go(`Next: ${STEP_NAMES[7]}`, `/treasury/${ref}?step=7`, "twin-next");
  }

  if (truth === undefined) return { kind: "wait", label: "Read again" };
  const t = record?.treasury;
  // Before a treasury exists, the first two steps lead on in order.
  if (t === undefined && page.kind === "step" && page.step <= 2) {
    if (page.step === 1 && REFERENCE_TREASURY !== undefined) {
      return go(`Next: ${STEP_NAMES[2]}`, stepHref(2, record));
    }
    return go(`Next: ${STEP_NAMES[3]}`, "/create");
  }
  // After the books: Verify, then the two previews, then the end.
  if (truth === 7 && t !== undefined) {
    if (page.kind === "preview") {
      return page.which === "govern"
        ? go(`Next: ${PREVIEW_ORDER}`, `/treasury/${t}?step=orders`, "preview-order")
        : { kind: "finish", label: FINISH_WALK };
    }
    if (page.kind === "step" && page.step === 7 && path === "/verify") {
      return go(`Next: ${PREVIEW_GOVERN}`, `/govern/${t}`, "preview-govern");
    }
    if (page.kind === "step" && page.step === 7 && onStepPage(7, record, path, proposal)) {
      return go(`Next: ${CHECK_ID}`, "/verify?step=7");
    }
  }
  const to = pointerOf(truth, page, record, path, proposal);
  if (to.kind === "go") {
    const words = nextStepWords(to.step, to.href);
    return go(`${words.lead}${words.name}`, words.href);
  }
  if (to.kind === "here") return { kind: "here", text: HERE[to.step] ?? STEP_HONESTY[to.step] };
  return { kind: "wait", label: "Read again" };
}

/** The bar's one sentence for a page: what the step is and what is real at it. */
export function sayOf(mode: "own" | "twin", page: PageStep, path: string): string {
  if (page.kind === "preview") {
    const what = page.which === "govern" ? "a change to the rules" : "a standing order";
    const does = page.which === "govern" ? "what it would do" : "what it would pay";
    return mode === "twin"
      ? `Draft ${what} and read ${does}; nothing is signed or posted.`
      : `Draft ${what} and read ${does}; nothing is posted unless you press its button.`;
  }
  if (page.kind === "none") return "This page is not a step of the walk.";
  if (page.step === 7 && path === "/verify") {
    const which = mode === "twin" ? "Use the example payout's id" : "Use your payout's id";
    return `Press "${which}", then Verify: this browser checks the payout again from its raw data.`;
  }
  if (mode === "twin") {
    if (page.step === 1) return TWIN_LINE;
    if (page.step === 2) {
      return path.startsWith("/proposal/")
        ? "This payout was proposed, approved by two passkeys and sent: what steps 3 to 6 make."
        : "Open the payout from the list to see what steps 3 to 6 make; they need passkeys, so here you read them.";
    }
    if (page.step !== 7) return TWIN_LINE;
  }
  return STEP_HONESTY[page.step];
}

/**
 * The step the bar may state: what was read for the current announcement of a change, or nothing.
 * A read made before a change (the creation finished, a payout posted) describes the world before
 * it, so it is never shown as the present; the bar says it is reading instead.
 */
export function derivedNow<T>(
  read: { readonly generation: number; readonly value: T } | undefined,
  generation: number,
): T | undefined {
  return read !== undefined && read.generation === generation ? read.value : undefined;
}
