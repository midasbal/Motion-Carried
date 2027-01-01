import {
  type Approval,
  type Approver,
  accountExists,
  approvalFromAssertion,
  type BootstrapRemoval,
  type CreateEnv,
  type CreateInput,
  type CreateOutcome,
  type CreatePlan,
  type CreateProgress,
  CreateStopped,
  DEFAULT_HORIZON_DAYS,
  draftBootstrapRemoval,
  draftOf,
  explainStop,
  FaucetAlreadyFunded,
  formatAmount,
  fundFromFriendbot,
  jsonRpc,
  type PasskeyCredential,
  PERIOD_DAY_LEDGERS,
  PERIOD_WEEK_LEDGERS,
  type PlanSigner,
  type PlanToken,
  type PreparedCreate,
  parseAmount,
  parsePasskeySignerText,
  parseSignerLine,
  plain,
  planOrStop,
  prepareCreate,
  priceWarning,
  proposerMessage,
  proposerProofFromAssertion,
  readNetworkPrices,
  readSmartBalances,
  resolveSecondToken,
  runCreate,
  setupApprovals,
  signerId,
  TESTNET_CONTRACTS,
  whyText,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { type CreationForm, noteCreation, startCreation } from "./creation-record.js";
import type { AppEnv } from "./env.js";
import type { ListStore, RegisteredLine } from "./passkey.js";
import { planRentExtend, sendRent } from "./rent.js";
import type { PasskeyKit } from "./signers.js";
import { linesOf, passkeyHostSentence, signingRefusal } from "./signing.js";
import { failureText } from "./text.js";

/** What a person fills in: everything else is the plan's own defaults, as the command line has them. */
export interface CreateForm {
  readonly name: string;
  /** One signer per line: passkey:... or delegated:G.... */
  readonly signers: string;
  /** Whole units of XLM a payout rule lets through per period; empty with `noLimit`. */
  readonly limit: string;
  readonly noLimit: boolean;
  readonly period: "day" | "week";
  /** Empty means the plan's default for this many signers. */
  readonly governance: string;
  readonly payout: string;
  /** A second token to pay: a contract address or CODE:ISSUER; empty or absent means XLM only. */
  readonly token?: string;
  /** Whole units of the second token a payout rule lets through per period; empty with `tokenNoLimit`. */
  readonly tokenLimit?: string;
  readonly tokenNoLimit?: boolean;
}

/** Why a page cannot make a treasury at all (not the test network, no RPC), or undefined. */
export function createRefusal(app: AppEnv): string | undefined {
  const refused = signingRefusal(app);
  if (refused) return refused;
  if (app.readers.rpc === undefined) {
    return "This app has no Soroban RPC configured, so a treasury cannot be made here.";
  }
  return undefined;
}

/** What the shared creation code reads and writes, from the page's environment. */
export function createEnvOf(app: AppEnv): CreateEnv {
  const rpc = app.readers.rpc;
  const horizon = app.readers.horizon;
  if (rpc === undefined || horizon === undefined) {
    throw new Error("This app has no Soroban RPC configured.");
  }
  return {
    network: app.network,
    rpc,
    horizon,
    client: () => app.client(false),
  };
}

const credentialOf = (keyData: Uint8Array): PasskeyCredential => ({
  publicKey65: keyData.slice(0, 65),
  credentialId: keyData.slice(65),
});

/** The shape of a complete passkey line, for the sentence that explains a line that is not one. */
const COMPLETE_PASSKEY_SHAPE =
  "passkey:04...-8 characters (passkey:, the key in hex, a dash, then an 8 character check)";

/**
 * Why a line is not a signer, in the words that fit what was typed: a long run of hex or a start
 * of "passkey" is a passkey line that was cut short or lost its start; a short plain word is a key
 * name, which belongs to the command line's keystore and means nothing on a page.
 */
export function unreadableSignerLine(line: string): string {
  const shown = `"${plain(line.trim().slice(0, 40))}"`;
  const t = line.trim();
  const incomplete =
    /^passkey/i.test(t) || /^(04)?[0-9a-f]{24,}/i.test(t) || /[0-9a-f]{40,}/i.test(t);
  if (incomplete) {
    return `${shown} looks like an incomplete passkey line. A complete line looks like ${COMPLETE_PASSKEY_SHAPE}. Copy all of it from the Passkey page that registered the passkey.`;
  }
  if (/^[A-Za-z][\w.-]{0,31}$/.test(t)) {
    return `${shown} is not a passkey line or delegated:G.... A key name belongs to the command line's keystore, which a page has none of.`;
  }
  return `${shown} is not a passkey line (${COMPLETE_PASSKEY_SHAPE}) or delegated:G....`;
}

/**
 * The signers as typed, one per line, the way the command line reads them; a passkey registered in
 * this browser is marked as held here, so the page can ask it for approvals. A name from a keystore
 * means nothing on a page and is refused as such.
 */
export function parseSigners(text: string, held: readonly RegisteredLine[]): PlanSigner[] {
  const mine = new Set(held.map((h) => h.fingerprint));
  const out: PlanSigner[] = [];
  for (const [i, line] of linesOf(text).entries()) {
    let parsed: ReturnType<typeof parseSignerLine>;
    try {
      parsed = parseSignerLine(line);
    } catch (e) {
      throw new Error(`Signer ${i + 1}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!parsed) throw new Error(`Signer ${i + 1}: ${unreadableSignerLine(line)}`);
    if (
      parsed.ref.kind === "external" &&
      parsed.ref.verifier === TESTNET_CONTRACTS.ed25519Verifier
    ) {
      throw new Error(
        `Signer ${i + 1}: a page cannot sign for an ed25519:G... key, so this page does not make treasuries with one; make it with the command line (npm run carried -- treasury create smart), or give a passkey line or delegated:G....`,
      );
    }
    const here =
      parsed.ref.kind === "external" &&
      parsed.ref.verifier === TESTNET_CONTRACTS.webauthnVerifier &&
      mine.has(parsePasskeySignerText(line).fingerprint);
    out.push({ ...parsed, ...(here ? { here: true as const } : {}) });
  }
  return out;
}

function periodLedgers(p: CreateForm["period"]): number {
  return p === "week" ? PERIOD_WEEK_LEDGERS : PERIOD_DAY_LEDGERS;
}

const count = (text: string, what: string): number | undefined => {
  const t = text.trim();
  if (t === "") return undefined;
  if (!/^\d+$/.test(t) || Number(t) < 1)
    throw new Error(`The ${what} threshold is a whole number from 1.`);
  return Number(t);
};

/** The creation input of the form: native XLM with the limit, the signers as typed, the paying key a disposable one. */
export function inputOf(
  app: AppEnv,
  form: CreateForm,
  signers: readonly PlanSigner[],
  creator: string,
  /** The second token, read from the chain by `secondTokenOf`; absent when the form names none. */
  second?: PlanToken,
): CreateInput {
  if (!form.noLimit && form.limit.trim() === "") {
    throw new Error("Give the most a payout rule lets through each period, or tick no limit.");
  }
  const governance = count(form.governance, "governance");
  const payout = count(form.payout, "payout");
  return {
    ...(form.name.trim() ? { name: plain(form.name.trim()) } : {}),
    network: app.network.name,
    signers,
    ...(governance !== undefined ? { governanceThreshold: governance } : {}),
    ...(payout !== undefined ? { payoutThreshold: payout } : {}),
    tokens: [
      {
        contract: TESTNET_CONTRACTS.nativeAsset,
        label: "XLM",
        decimals: 7,
        limit: form.noLimit ? null : parseAmount(form.limit.trim(), 7),
        periodLedgers: periodLedgers(form.period),
      },
      ...(second ? [second] : []),
    ],
    deployer: { address: creator, disposable: true },
    memberKeys: [],
    extendDays: DEFAULT_HORIZON_DAYS,
  };
}

/**
 * The second token of a form, read from the chain with the code the command line's `--token` uses
 * (its decimals decide how its limit is read), or undefined when the form names none. A token the
 * plan cannot take is refused in one sentence before anything is made.
 */
export async function secondTokenOf(app: AppEnv, form: CreateForm): Promise<PlanToken | undefined> {
  const text = (form.token ?? "").trim();
  if (text === "") return undefined;
  return resolveSecondToken(createEnvOf(app).rpc, app.network, {
    token: text,
    limit: form.tokenLimit ?? "",
    noLimit: form.tokenNoLimit ?? false,
    periodLedgers: periodLedgers(form.period),
  });
}

/** A key for this one creation: in memory only, never one of the team's signers, never written anywhere. */
export const newCreator = (): Keypair => Keypair.random();

/** Fund the creator from the test network's faucet (once: an existing account is left alone). */
export async function fundCreator(app: AppEnv, creator: Keypair): Promise<void> {
  const refused = createRefusal(app);
  if (refused) throw new Error(refused);
  const env = createEnvOf(app);
  // Only a real "no such account" asks the faucet; a read that failed (Horizon, then the RPC) is raised with its sentence.
  if (await accountExists({ horizon: env.horizon, rpc: env.rpc }, creator.publicKey())) return;
  try {
    await fundFromFriendbot(app.network, creator.publicKey());
  } catch (e) {
    if (!(e instanceof FaucetAlreadyFunded)) throw e;
  }
}

/**
 * The plan as the command line shows it, for this form; a plan that cannot be made throws a
 * sentence. The paying key is not funded here: the plan is priced from a public account, and the
 * faucet is asked only when the person has confirmed (see `runPlan`).
 */
export async function planCreate(
  app: AppEnv,
  form: CreateForm,
  held: readonly RegisteredLine[],
  creator: Keypair,
): Promise<PreparedCreate> {
  const refused = createRefusal(app);
  if (refused) throw new Error(refused);
  const signers = parseSigners(form.signers, held);
  if (signers.length === 0) throw new Error("Add at least one signer.");
  const second = await secondTokenOf(app, form);
  const input = inputOf(app, form, signers, creator.publicKey(), second);
  try {
    planOrStop(input);
    return await prepareCreate(createEnvOf(app), input, {
      disposableCreator: true,
      fundedLater: true,
    });
  } catch (e) {
    if (e instanceof CreateStopped) throw new Error(e.message);
    throw e;
  }
}

/** Where a passkey prompt stands in a full setup: shown before each one. */
export interface PromptInfo {
  readonly prompt: number;
  readonly of: number;
  readonly step: number;
  readonly ofSteps: number;
  /** What the step does, in words. */
  readonly what: string;
}

/** What a setup step does, for a person: the shared code's words made plain. */
export function stepWords(purpose: string): string {
  if (purpose.startsWith("add rule ")) return `add the rule "${purpose.slice("add rule ".length)}"`;
  if (purpose === "prove the governance rule") {
    return "prove that the governance rule can authorize a real call";
  }
  if (purpose === "remove the bootstrap rule") return "remove setup rule 0";
  return purpose;
}

/** The line shown while a prompt is open. */
export const promptLine = (p: PromptInfo): string =>
  `Passkey ${p.prompt} of ${p.of}, step ${p.step} of ${p.ofSteps}: ${p.what}`;

/**
 * The approvals of a full setup, one passkey prompt for each governance signer this browser
 * holds, each answer checked here before it is used. The page asks only the passkey it needs, so
 * nobody is made to pick from a list. `onPrompt` is told before each prompt opens.
 */
export function passkeyApprover(
  app: AppEnv,
  plan: CreatePlan,
  kit: PasskeyKit,
  onPrompt?: (p: PromptInfo) => void,
  /** The steps and prompts of a creation that is being finished (fewer than a whole one's). */
  counts?: { readonly steps: number; readonly total: number },
): Approver {
  const { steps, total } = counts ?? setupApprovals(plan);
  let step = 0;
  let prompt = 0;
  return async (proposal, purpose) => {
    step += 1;
    const out: Approval[] = [];
    for (const s of plan.signing) {
      if (s.ref.kind !== "external") throw new Error("This page signs only for passkeys.");
      const credential = credentialOf(s.ref.keyData);
      prompt += 1;
      onPrompt?.({ prompt, of: total, step, ofSteps: steps, what: stepWords(purpose) });
      let response: Awaited<ReturnType<PasskeyKit["forProposal"]>>;
      try {
        response = await kit.forProposal(proposal, [credential]);
      } catch (e) {
        throw new Error(passkeyHostSentence(app, kit.rpId, whyText(e)));
      }
      out.push(
        await approvalFromAssertion(proposal, [credential], s.ref.verifier, response, {
          rpId: kit.rpId,
          origin: kit.origin,
        }),
      );
    }
    return out;
  };
}

/** How far a creation got and what the page can say about it. */
export interface CreateEnded {
  readonly outcome?: CreateOutcome;
  /** The plain account of a run that stopped part way, from the shared creation code. */
  readonly stopped?: string;
  readonly progress: CreateProgress;
  readonly error?: string;
}

/** A step as the page lists it. */
export interface ShownStep {
  /** The core's name for the step, when it has one (the deploy step carries the new account in `detail`). */
  readonly id?: string;
  readonly step: string;
  readonly txHash?: string;
  readonly detail?: string;
}

/** What the page wants to hear while a plan runs, and where it keeps its public record. */
export interface RunHooks {
  readonly onStep?: (step: ShownStep) => void;
  readonly onPrompt?: (p: PromptInfo) => void;
  /** Where the public record of this creation is kept; absent where storage is unavailable. */
  readonly store?: ListStore;
  /** The signer lines as typed, kept in the record. */
  readonly signerLines?: readonly string[];
  /** The rest of the form, kept in the record so the creation can be finished later. */
  readonly form?: CreationForm;
  /** Called when the record could not be written. */
  readonly onRecordLost?: () => void;
}

/**
 * Fund the paying key from the faucet (this is the first and only faucet request of a creation,
 * made after the person confirmed), then run the plan with it and the passkeys held here; every
 * step is reported as it lands and written to the public record.
 */
export async function runPlan(
  app: AppEnv,
  prepared: PreparedCreate,
  creator: Keypair,
  kit: PasskeyKit,
  hooks: RunHooks = {},
): Promise<CreateEnded> {
  const progress: CreateProgress = {};
  const { store, onRecordLost } = hooks;
  const now = (): number => app.now();
  const keep = (change: Parameters<typeof noteCreation>[2], start = false): void => {
    if (!store) return;
    const ok = start
      ? startCreation(store, prepared.plan, hooks.signerLines ?? [], now(), hooks.form)
      : noteCreation(store, prepared.plan, change, now());
    if (!ok) onRecordLost?.();
  };
  keep({}, true);
  try {
    await fundCreator(app, creator);
  } catch (e) {
    keep({ stage: "stopped", step: "" });
    return {
      progress,
      error: `${plain(e instanceof Error ? e.message : String(e), { keep: "\n" })}\nNothing was created.`,
    };
  }
  hooks.onStep?.({ step: "funded the paying key from the test network's faucet" });
  try {
    const outcome = await runCreate(createEnvOf(app), prepared.plan, {
      deployer: creator,
      keys: new Map(),
      approve: passkeyApprover(app, prepared.plan, kit, hooks.onPrompt),
      onStep: (s) => {
        hooks.onStep?.(s);
        keep({
          step: s.step,
          ...(s.id === "deploy" && s.detail
            ? { account: s.detail, stage: "created" as const }
            : {}),
        });
      },
      progress,
    });
    keep({
      stage: outcome.result.bootstrapRemoved ? "finished" : "created",
      account: outcome.result.account,
    });
    return { outcome, progress };
  } catch (e) {
    keep({ stage: "stopped", ...(progress.account ? { account: progress.account } : {}) });
    const stopped = explainStop(prepared.plan, e, progress, { disposableCreator: true });
    return {
      progress,
      ...(stopped ? { stopped } : {}),
      error: plain(e instanceof Error ? e.message : String(e), { keep: "\n" }),
    };
  }
}

/**
 * The Create button's words: what pressing it costs, before it is pressed (the passkey prompts the
 * plan asks for and the one faucet request that funds the paying key).
 */
export function createButtonLabel(plan: CreatePlan): string {
  const { total } = setupApprovals(plan);
  const prompts =
    total === 0 ? "no passkey prompt now" : `${total} passkey prompt${total === 1 ? "" : "s"}`;
  return `Create the treasury (${prompts}, 1 faucet request)`;
}

/** The funding button's words: what pressing it costs. */
export const FUND_BUTTON_LABEL = "Fund it from the test network's faucet (2 faucet requests)";

/** How long the new balance entry is kept alive by the funding flow. */
export const FUND_KEEP_DAYS = 90;

/** What the funding button says it does beside it, before it is pressed. */
export const FUND_NOTE = `Funding asks the test network's faucet to pay the treasury, then keeps the balance entry it creates alive for ${FUND_KEEP_DAYS} days (a new entry has only a short life). That extension is paid by a key this page makes for fees: the faucet funds it too (a second request, once for each page load), it holds nothing of the treasury's, signs nothing for it and is not saved.`;

/** What the treasury holds in the network's native asset, in stroops, read from the chain through the Soroban RPC. A failed read throws its own sentence. */
export async function readNativeHeld(app: AppEnv, account: string): Promise<bigint> {
  const url = app.network.rpcUrl;
  if (!url) throw new Error("this app has no Soroban RPC configured");
  const read = await readSmartBalances(jsonRpc(url), app.network.passphrase, account, ["native"]);
  const native = read.balances[0];
  if (!native || native.error) throw new Error(native?.error ?? "no balance was read");
  return BigInt(native.balance);
}

/** What a funding made: the words for the page and the transactions a person can open. */
export interface FundResult {
  readonly text: string;
  readonly transactions: readonly { readonly what: string; readonly hash: string }[];
  /** The balance entry was not extended: the page links the treasury's Rent page, where it can be. */
  readonly rentPage?: boolean;
}

/** The pieces of the funding flow, so a test can hand each one a canned answer. Nothing else changes them. */
export const fundSteps = {
  fund: fundFromFriendbot,
  /** What the treasury holds in the native asset, read from the chain (stroops); a failed read throws. */
  held: readNativeHeld,
  plan: planRentExtend,
  send: sendRent,
  /** Waits between looks for the new entry: the node may not show it for a ledger or two. */
  pause: (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms)),
};

const FIND_ENTRY_TRIES = 6;

/**
 * Test lumens for a treasury, then the new balance entry kept alive for `FUND_KEEP_DAYS` days in
 * the same flow, paid by the key the page already uses for fees (the one the Rent page and Execute
 * use). Funding is the person's one press; the extension only keeps what the faucet made from
 * running out. If the extension cannot be made, the funding stands and the sentence says where the
 * page's own Extend or restore rent control is.
 */
export async function fundTreasury(
  app: AppEnv,
  account: string,
  note: (line: string) => void = () => undefined,
): Promise<FundResult> {
  const refused = createRefusal(app);
  if (refused) throw new Error(refused);
  const transactions: { what: string; hash: string }[] = [];
  let funded: string;
  try {
    const answer = await fundSteps.fund(app.network, account);
    if (answer?.hash !== undefined) {
      transactions.push({ what: "Test lumens from the faucet", hash: answer.hash });
    }
    funded = `The test network's faucet funded ${account}.`;
  } catch (e) {
    // A faucet that failed is not the last word: the chain is asked what the treasury holds before
    // any failure is reported (a first try that ran past its time limit may have worked, and the
    // answer to the second is then "already funded").
    const held = await fundSteps.held(app, account).catch(() => undefined);
    if (held !== undefined && held > 0n) {
      const said = e instanceof FaucetAlreadyFunded ? "it is already funded" : failureText(e);
      funded = `The treasury ${account} already holds ${formatAmount(held)} XLM, so it is funded (the faucet answered: ${said}).`;
    } else if (e instanceof FaucetAlreadyFunded) {
      funded = `The test network's faucet says ${account} is already funded.`;
    } else {
      throw e;
    }
  }
  const result = (text: string, rentPage = false): FundResult => ({ text, transactions, rentPage });
  try {
    let plan = await fundSteps.plan(app, account, FUND_KEEP_DAYS);
    for (let i = 1; i < FIND_ENTRY_TRIES && plan.nothing !== undefined; i++) {
      await fundSteps.pause(2000);
      plan = await fundSteps.plan(app, account, FUND_KEEP_DAYS);
    }
    if (plan.nothing !== undefined) {
      return result(
        `${funded} Its balance entry was not shown by the node yet: open this treasury's Rent page and use Extend or restore rent to keep it alive for ${FUND_KEEP_DAYS} days.`,
        true,
      );
    }
    const done = await fundSteps.send(app, plan, plan.code, note);
    for (const hash of done.hashes ?? []) {
      transactions.push({ what: "Balance entry kept alive", hash });
    }
    const after =
      done.daysAfter === undefined
        ? ""
        : ` (the chain now shows ${Math.floor(done.daysAfter)} days left)`;
    return result(
      `${funded} Its balance entry was extended to ${FUND_KEEP_DAYS} days${after}, paid by the key this page uses for fees: made for this load, funded by the faucet, never a signer and not saved.`,
    );
  } catch (e) {
    return result(
      `${funded} Its balance entry could not be extended from here (${failureText(e)}): use Extend or restore rent on this treasury's Rent page to keep it alive for ${FUND_KEEP_DAYS} days.`,
      true,
    );
  }
}

// ------------------------------------------------------------------ finishing a handover

/** A passkey of the plan's signers that this browser holds, to propose with. */
export function proposerOf(plan: CreatePlan): PlanSigner | undefined {
  return plan.input.signers.find((s) => s.here);
}

export interface RemovalDraft {
  readonly removal: BootstrapRemoval;
  readonly message: string;
}

export async function draftRemoval(
  app: AppEnv,
  account: string,
  proposer: PlanSigner,
): Promise<RemovalDraft> {
  const env = createEnvOf(app);
  const removal = await draftBootstrapRemoval(env.rpc, env.network, env.horizon, {
    account,
    creator: signerId(proposer.ref),
    now: app.now(),
    names: app.signerNames(),
    client: () => app.client(false),
    surface: "web",
  });
  return { removal, message: proposerMessage(removal.proposal) };
}

/** Prove, with the passkey held here, that a signer of the treasury drafted the removal, and post it to the pool. */
export async function postRemoval(
  app: AppEnv,
  draft: RemovalDraft,
  proposer: PlanSigner,
  kit: PasskeyKit,
): Promise<{ id: string }> {
  if (proposer.ref.kind !== "external") throw new Error("Only a passkey proposes from this page.");
  const credential = credentialOf(proposer.ref.keyData);
  let response: Awaited<ReturnType<PasskeyKit["forMessage"]>>;
  try {
    response = await kit.forMessage(draft.message, [credential]);
  } catch (e) {
    throw new Error(passkeyHostSentence(app, kit.rpId, whyText(e)));
  }
  const proof = await proposerProofFromAssertion(
    draft.removal.proposal,
    credential,
    proposer.ref.verifier,
    response,
    { rpId: kit.rpId, origin: kit.origin },
  );
  const posted = await app.client().create(draftOf(draft.removal.proposal), proof);
  return { id: posted.proposal.id };
}

/** What the page learns about the network's fees when it opens: a warning to show, none, or that they could not be read. */
export type PriceRead =
  | { readonly kind: "warning"; readonly text: string }
  | { readonly kind: "ordinary" }
  | { readonly kind: "unreadable" };

/** Read the fees once (a simulated deployment and extension, nothing sent) and say what the person should know before starting. */
export async function readPriceWarning(app: AppEnv): Promise<PriceRead> {
  const rpc = app.readers.rpc;
  if (rpc === undefined || app.network.name !== "testnet") return { kind: "unreadable" };
  try {
    const text = priceWarning(await readNetworkPrices(rpc, app.network));
    return text === undefined ? { kind: "ordinary" } : { kind: "warning", text };
  } catch {
    return { kind: "unreadable" };
  }
}

/** What a page shows of the creation it last made. A new plan starts with none of it. */
export interface LastCreation {
  readonly outcome: CreateOutcome | undefined;
  readonly steps: ShownStep[];
  readonly stopped: string;
  readonly funded: string;
  readonly removal: { text: string; id?: string } | undefined;
  readonly promptText: string;
  readonly recordLost: boolean;
}

/** Nothing of a last creation: the state a page starts in and returns to when a new plan is checked. */
export const noCreation = (): LastCreation => ({
  outcome: undefined,
  steps: [],
  stopped: "",
  funded: "",
  removal: undefined,
  promptText: "",
  recordLost: false,
});

/** The paying key a new plan may use: the one a finished creation spent is never used again. */
export const payerForNextPlan = (
  finished: boolean,
  payer: Keypair | undefined,
): Keypair | undefined => (finished ? undefined : payer);
