import {
  type Approval,
  type Approver,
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
  fundFromFriendbot,
  type PasskeyCredential,
  PERIOD_DAY_LEDGERS,
  PERIOD_WEEK_LEDGERS,
  type PlanSigner,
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
  runCreate,
  signerId,
  TESTNET_CONTRACTS,
  whyText,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import type { RegisteredLine } from "./passkey.js";
import type { PasskeyKit } from "./signers.js";
import { linesOf, passkeyHostSentence, signingRefusal } from "./signing.js";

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
    if (!parsed) {
      throw new Error(
        `Signer ${i + 1}: "${plain(line.slice(0, 40))}" is not a passkey line or delegated:G.... A key name belongs to the command line's keystore, which a page has none of.`,
      );
    }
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
    ],
    deployer: { address: creator, disposable: true },
    memberKeys: [],
    extendDays: DEFAULT_HORIZON_DAYS,
  };
}

/** A key for this one creation: in memory only, never a signer, never written anywhere. */
export const newCreator = (): Keypair => Keypair.random();

/** Fund the creator from the test network's faucet (once: an existing account is left alone). */
export async function fundCreator(app: AppEnv, creator: Keypair): Promise<void> {
  const refused = createRefusal(app);
  if (refused) throw new Error(refused);
  try {
    await createEnvOf(app).horizon.loadAccount(creator.publicKey());
    return;
  } catch {
    // Not there yet: ask the faucet.
  }
  await fundFromFriendbot(app.network, creator.publicKey());
}

/** The plan as the command line shows it, for this form; a plan that cannot be made throws a sentence. */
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
  const input = inputOf(app, form, signers, creator.publicKey());
  try {
    // A plan that cannot be made is refused before the faucet is asked for anything.
    planOrStop(input);
    await fundCreator(app, creator);
    return await prepareCreate(createEnvOf(app), input, { disposableCreator: true });
  } catch (e) {
    if (e instanceof CreateStopped) throw new Error(e.message);
    throw e;
  }
}

/**
 * The approvals of a full setup, one passkey prompt for each governance signer this browser
 * holds, each answer checked here before it is used. The page asks only the passkey it needs, so
 * nobody is made to pick from a list.
 */
export function passkeyApprover(app: AppEnv, plan: CreatePlan, kit: PasskeyKit): Approver {
  return async (proposal) => {
    const out: Approval[] = [];
    for (const s of plan.signing) {
      if (s.ref.kind !== "external") throw new Error("This page signs only for passkeys.");
      const credential = credentialOf(s.ref.keyData);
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

/** Run the plan with the creator key and the passkeys held here; every step is reported as it lands. */
export async function runPlan(
  app: AppEnv,
  prepared: PreparedCreate,
  creator: Keypair,
  kit: PasskeyKit,
  onStep: Parameters<typeof runCreate>[2]["onStep"],
): Promise<CreateEnded> {
  const progress: CreateProgress = {};
  try {
    const outcome = await runCreate(createEnvOf(app), prepared.plan, {
      deployer: creator,
      keys: new Map(),
      approve: passkeyApprover(app, prepared.plan, kit),
      ...(onStep ? { onStep } : {}),
      progress,
    });
    return { outcome, progress };
  } catch (e) {
    const stopped = explainStop(prepared.plan, e, progress, { disposableCreator: true });
    return {
      progress,
      ...(stopped ? { stopped } : {}),
      error: plain(e instanceof Error ? e.message : String(e), { keep: "\n" }),
    };
  }
}

/** A hundred test lumens for a treasury that was just made (the faucet gives it one request). */
export async function fundTreasury(app: AppEnv, account: string): Promise<void> {
  const refused = createRefusal(app);
  if (refused) throw new Error(refused);
  await fundFromFriendbot(app.network, account);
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
