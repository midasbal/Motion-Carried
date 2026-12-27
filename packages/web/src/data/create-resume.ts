import {
  type CreateOutcome,
  type CreatePlan,
  type CreateProgress,
  CreateStopped,
  type CreationState,
  explainStop,
  plain,
  planOrStop,
  type ResumeSummary,
  readCreationState,
  resumeSummary,
  resumeText,
  runCreate,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import {
  type CreateEnded,
  type CreateForm,
  createEnvOf,
  createRefusal,
  fundCreator,
  inputOf,
  type PromptInfo,
  parseSigners,
  passkeyApprover,
  type ShownStep,
  secondTokenOf,
} from "./create.js";
import {
  type CreationRecord,
  creationOfAccount,
  creationsOf,
  noteCreationOf,
} from "./creation-record.js";
import type { AppEnv } from "./env.js";
import type { ListStore, RegisteredLine } from "./passkey.js";
import type { PasskeyKit } from "./signers.js";

/**
 * Finding an unfinished creation again and carrying it on. The page keeps, in this browser, the
 * public parts of what a person filled in (the signer lines, the name, the limits). Given one of
 * those and the account's address, the chain says how far the creation got, and the same setup code
 * as a fresh creation does the rest with a new paying key that is made only after the person
 * confirms. Nothing here ever holds a signer's key.
 */

/** The records of this browser that could still be unfinished: everything but a creation that finished. */
export function unfinishedRecords(store: ListStore, network: string): CreationRecord[] {
  return creationsOf(store, network).filter((r) => r.stage !== "finished");
}

export const formOfRecord = (r: CreationRecord): CreateForm | undefined =>
  r.form === undefined ? undefined : { name: r.name, signers: r.signers.join("\n"), ...r.form };

/** What the chain showed for an account and a creation plan of this browser. */
export type ResumeLook =
  | {
      readonly kind: "unfinished";
      readonly record: CreationRecord;
      readonly account: string;
      /** The plan, with the new paying key as its payer. */
      readonly plan: CreatePlan;
      readonly state: Extract<CreationState, { kind: "unfinished" }>;
      readonly summary: ResumeSummary;
      /** What the person reads and the short code they type to say they did. */
      readonly text: string;
      readonly token: string;
    }
  | { readonly kind: "finished"; readonly account: string }
  /** Nothing can be done from here: one sentence on why and what to do. */
  | { readonly kind: "cannot"; readonly text: string };

const NO_PLAN =
  "This browser holds no plan that fits this account (a creation is finished from the browser that began it, which keeps its public plan). The account holds no funds. If it is not wanted, leave it unused and make a new treasury; if its governance rule is already on chain, its governance signers can remove the setup rule 0 on the Govern page.";

/**
 * Look at the chain for an unfinished creation. `address` is the account to look at (typed, or
 * the one the record kept); `record` narrows the search to one record of this browser. The paying
 * key is only a stand-in for the plan: it is not funded here.
 */
export async function lookForCreation(
  app: AppEnv,
  store: ListStore,
  held: readonly RegisteredLine[],
  creator: Keypair,
  target: { readonly address?: string; readonly record?: CreationRecord },
): Promise<ResumeLook> {
  const refused = createRefusal(app);
  if (refused) return { kind: "cannot", text: refused };
  const env = createEnvOf(app);
  const candidates = target.record
    ? [target.record]
    : unfinishedRecords(store, app.network.name).filter(
        (r) => r.account === undefined || r.account === target.address,
      );
  const address = target.address ?? target.record?.account;
  if (address === undefined) {
    return {
      kind: "cannot",
      text: "No account was recorded for this creation, so there is nothing to look at: type the treasury's address if you know it, or make a new treasury.",
    };
  }
  let reason = NO_PLAN;
  for (const record of candidates) {
    const form = formOfRecord(record);
    if (form === undefined) continue;
    let plan: CreatePlan;
    try {
      const signers = parseSigners(form.signers, held);
      const second = await secondTokenOf(app, form);
      plan = planOrStop(inputOf(app, form, signers, creator.publicKey(), second));
    } catch (e) {
      reason = plain(e instanceof CreateStopped || e instanceof Error ? e.message : String(e), {
        keep: "\n",
      });
      continue;
    }
    const state = await readCreationState(env.rpc, env.network, plan, address);
    if (state.kind === "absent") {
      return { kind: "cannot", text: `The network has no contract at ${address}.` };
    }
    if (state.kind === "finished") return { kind: "finished", account: address };
    if (state.kind === "other") {
      reason = `The account is not an unfinished creation of the plan this browser kept: ${state.why}. ${NO_PLAN}`;
      continue;
    }
    const summary = resumeSummary(plan, state);
    return {
      kind: "unfinished",
      record,
      account: address,
      plan,
      state,
      summary,
      ...resumeText(plan, address, summary),
    };
  }
  return { kind: "cannot", text: reason };
}

/**
 * Finish a creation. The new paying key is funded from the test network's faucet (the only request,
 * made after the person confirmed), then the same creation code carries on from what is on chain:
 * the remaining rules, the proof of the governance rule and the removal of the setup rule 0, and
 * the rent. The public record of this browser follows each step.
 */
export async function runResume(
  app: AppEnv,
  found: Extract<ResumeLook, { kind: "unfinished" }>,
  held: readonly RegisteredLine[],
  creator: Keypair,
  kit: PasskeyKit,
  hooks: {
    readonly onStep?: (s: ShownStep) => void;
    readonly onPrompt?: (p: PromptInfo) => void;
    readonly store?: ListStore;
  } = {},
): Promise<CreateEnded & { readonly plan: CreatePlan }> {
  const { record, account } = found;
  const form = formOfRecord(record) as CreateForm;
  // The plan again with the key made now as its payer: the plan read before had only a stand-in.
  const plan = planOrStop(
    inputOf(
      app,
      form,
      parseSigners(form.signers, held),
      creator.publicKey(),
      await secondTokenOf(app, form),
    ),
  );
  const keep = (change: Parameters<typeof noteCreationOf>[3]): void => {
    if (hooks.store) noteCreationOf(hooks.store, record.network, record.token, change, app.now());
  };
  const progress: CreateProgress = { account };
  try {
    await fundCreator(app, creator);
  } catch (e) {
    return {
      plan,
      progress,
      error: `${plain(e instanceof Error ? e.message : String(e), { keep: "\n" })}\nNothing was sent.`,
    };
  }
  hooks.onStep?.({ step: "funded the new paying key from the test network's faucet" });
  try {
    const outcome: CreateOutcome = await runCreate(createEnvOf(app), plan, {
      deployer: creator,
      keys: new Map(),
      continueOn: account,
      approve: passkeyApprover(app, plan, kit, hooks.onPrompt, {
        steps: found.summary.steps,
        total: found.summary.prompts,
      }),
      onStep: (s) => {
        hooks.onStep?.(s);
        keep({ step: s.step });
      },
      progress,
    });
    keep({
      stage: outcome.result.bootstrapRemoved ? "finished" : "created",
      account: outcome.result.account,
    });
    return { plan, outcome, progress };
  } catch (e) {
    keep({ stage: "stopped", account });
    const stopped = explainStop(plan, e, progress, {
      disposableCreator: true,
      registerSkipped: true,
    });
    return {
      plan,
      progress,
      ...(stopped ? { stopped } : {}),
      error: plain(e instanceof Error ? e.message : String(e), { keep: "\n" }),
    };
  }
}

/**
 * The record this browser kept of a treasury it made, brought in line with the chain. A handover is
 * finished from a governance proposal that may be approved and run anywhere, so the record cannot
 * know; the chain does. When the rules on it are the plan's and no setup rule 0 is left, the record
 * is marked finished (once) and the page stops saying it is not. A chain that cannot be read leaves
 * the record as it was.
 */
export async function recordFollowingChain(
  app: AppEnv,
  store: ListStore,
  held: readonly RegisteredLine[],
  account: string,
  look: typeof lookForCreation = lookForCreation,
): Promise<CreationRecord | undefined> {
  const record = creationOfAccount(store, app.network.name, account);
  if (record === undefined || record.stage === "finished") return record;
  try {
    const seen = await look(app, store, held, Keypair.random(), { record });
    if (seen.kind === "finished") {
      noteCreationOf(store, record.network, record.token, { stage: "finished" }, app.now());
      return creationOfAccount(store, app.network.name, account);
    }
  } catch {
    // The record stays as it was; the page does not claim more than it knows.
  }
  return record;
}
