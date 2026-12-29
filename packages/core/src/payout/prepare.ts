import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { describeBalanceCheck } from "../accounts/balances.js";
import { describeRecipient } from "../accounts/payout.js";
import { isProductContract, productContracts } from "../accounts/policy-reach.js";
import { hasLimit, type RuleView } from "../accounts/rules.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { loadClassicAccount } from "../classic/account.js";
import { chooseInnerFee, describeFee, parseBaseFee } from "../classic/fee.js";
import { readBaseReserve } from "../classic/reserve.js";
import { highestOpen, type SlotChunk, slotCollision } from "../classic/slots.js";
import type { NetworkConfig } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import { POOL_LIMITS } from "../pool/wire.js";
import { createSmartPayoutChecked } from "../proposals/create.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { isClassicChunk, type Proposal, type ProposalStatus } from "../proposals/model.js";
import { NATIVE_UNITS } from "../proposals/screen.js";
import { readSmartState } from "../proposals/state.js";
import { InputRefused, ReadRefused } from "../refused.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { hasControls } from "../text.js";
import { composeClassicPayout, planClassicChunks, smartPayoutOf, totalsOf } from "./compose.js";
import { type ChainFacts, gatherFacts } from "./facts.js";
import type { KnownPayeeRead } from "./known.js";
import { NATIVE, type PayeeLine, tokenContractOf } from "./list.js";
import {
  evaluatePreflight,
  type PreflightInput,
  type PreflightReport,
  renderPreflight,
} from "./preflight.js";
import {
  askBookStatus,
  type BookStatusAnswer,
  createdLedgerOf,
  dustCheck,
  knownPayeesRead,
  type PayeeBook,
  parseLookalikeWindow,
} from "./proposal-check.js";

/**
 * Everything a payout needs to be checked and drafted, behind one door, for the command line and the
 * web page alike. The two differ only in what they hold locally: a machine may keep a payee book and
 * a browser keeps none; both give the chain readers, the pool and the clock.
 */
export interface PayoutEnv {
  readonly network: NetworkConfig;
  readonly readers: ChainReaders;
  /** An unchecked client for the pool (the reads here are advisory and say so when they fail). */
  readonly client: () => PoolClient;
  /** Unix seconds. */
  readonly now: () => number;
  /** The payee book this machine keeps, when it keeps one. */
  readonly book?: PayeeBook;
  /** Called as the reads go on (each batch of the list, each proposal), so a caller with a time limit sees them move. */
  readonly progress?: () => void;
  /** Where the text is read: a page says Execute, the command line says carried execute. */
  readonly surface?: "command-line" | "web";
}

const needRpc = (env: PayoutEnv): rpc.Server => {
  if (!env.readers.rpc) {
    throw new ReadRefused("No Soroban RPC is configured, so the payout cannot be checked.");
  }
  return env.readers.rpc;
};

const needHorizon = (env: PayoutEnv): Horizon.Server => {
  if (!env.readers.horizon) {
    throw new ReadRefused("No Horizon reader is configured, so the payout cannot be checked.");
  }
  return env.readers.horizon;
};

type SmartInput = NonNullable<PreflightInput["smart"]>;

/** What one preflight run found, the text of it and the facts it was judged on. */
export interface PreflightRun {
  readonly report: PreflightReport;
  readonly facts: ChainFacts;
  /** Notes before the report: the reach of the known-payee list, an unavailable dust guard. Already part of `text`. */
  readonly notes: readonly string[];
  readonly text: string;
  /** The decimals the payout's amounts were read with: the token's own, from the chain (seven for XLM and classic assets). */
  readonly decimals: number;
  /** The smart payout's token contract, or undefined for a classic payout. */
  readonly token?: string;
}

export interface PreflightParams {
  readonly kind: "classic" | "smart";
  readonly treasury: string;
  readonly lines: readonly PayeeLine[];
  readonly allowCreate?: boolean;
  readonly createsAccounts?: ReadonlySet<string>;
  readonly rule?: number;
  readonly batchContract?: string;
  /** The decimals the person expects of the token: refused when the token says otherwise. */
  readonly decimals?: number;
  readonly lookalike?: string;
  readonly label?: string;
  /** Classic: the fee in stroops the treasury itself pays, as the proposal's transactions carry it (see PreflightInput). */
  readonly treasuryFee?: bigint;
}

/** The addresses this treasury has paid, read from the chain, joined with the machine's book when it has one. */
export async function knownPayeesOf(
  env: PayoutEnv,
  treasury: string,
  kind: "classic" | "smart",
  /** The pool's answer about the books when the caller asked it already for the same check. */
  status?: Promise<BookStatusAnswer>,
): Promise<KnownPayeeRead> {
  return knownPayeesRead(
    env.readers,
    env.network,
    treasury,
    kind,
    env.book,
    await createdLedgerOf(env.client, treasury, status),
  );
}

/**
 * Why a rule cannot approve a payout of this token, in one sentence, or undefined when it can: a rule
 * scoped on another contract approves calls on that contract and nothing here, so a payout chosen
 * under it would only be refused by the treasury once it was approved and sent.
 */
export function ruleTokenRefusal(
  rule: Pick<RuleView, "id" | "name" | "scope"> | undefined,
  token: string,
): string | undefined {
  if (rule === undefined || rule.scope.kind !== "call" || rule.scope.contract === token) {
    return undefined;
  }
  return `Rule ${rule.id} ("${rule.name}") approves only payouts of the token ${rule.scope.contract}, not of ${token}: choose the payout rule for this token. Nothing was checked or sent.`;
}

/**
 * A policy or verifier contract holds nothing and sends nothing on, so a payment to one is lost.
 * The sentence that refuses the first such payee of a list, or undefined when there is none.
 */
export function policyPayeeRefusal(
  lines: readonly PayeeLine[],
  rules: readonly RuleView[],
): string | undefined {
  const contracts = productContracts(rules);
  for (const line of lines) {
    let base: string | undefined;
    try {
      base = describeRecipient(line.to).base;
    } catch {
      base = undefined;
    }
    if (base !== undefined && isProductContract(base, contracts)) {
      return `Line ${line.line}: ${base} is a policy, verifier or standing order policy contract. It holds nothing and sends nothing on, so every payment there would be lost. Nothing was checked or sent.`;
    }
  }
  return undefined;
}

/** Read the chain once for the whole list and evaluate every rule. */
export async function preflightPayout(env: PayoutEnv, p: PreflightParams): Promise<PreflightRun> {
  const server = needRpc(env);
  const passphrase = env.network.passphrase;
  // The four reads below do not depend on one another, so they go at once: the facts about the
  // lines, the payees this treasury has paid before, the pool's record of dust, and (smart) the
  // treasury's rules and limits. Each one is complete before anything is judged from it.
  const tick = <T>(read: Promise<T>): Promise<T> =>
    read.then((answer) => {
      env.progress?.();
      return answer;
    });
  const status = askBookStatus(env.client, p.treasury);
  const [facts, known, dust, read] = await Promise.all([
    tick(
      gatherFacts(server, {
        lines: p.lines,
        treasury: p.treasury,
        kind: p.kind,
        network: env.network,
        source: TESTNET_READ_SOURCE,
        ...(env.progress ? { progress: env.progress } : {}),
      }),
    ),
    tick(knownPayeesOf(env, p.treasury, p.kind, status)),
    tick(dustCheck(env.client, p.treasury, status)),
    p.kind === "smart"
      ? tick(
          readSmartState(server, env.network, p.treasury, TESTNET_READ_SOURCE, TESTNET_POLICIES, {
            units: NATIVE_UNITS,
          }),
        )
      : Promise.resolve(undefined),
  ]);
  const notes = [...known.notes];
  for (const u of known.unavailable)
    notes.push(
      `known payees: ${u} could not be read, so the first-payment and look-alike checks run on less.`,
    );
  if (dust.unavailable) notes.push(`dust guard unavailable: ${dust.unavailable}`);
  let smart: SmartInput | undefined;
  let decimals = 7;
  let token: string | undefined;
  if (p.kind === "smart" && read) {
    token = tokenContractOf(p.lines[0]?.asset ?? NATIVE, passphrase);
    const own = facts.decimals.get(token);
    if (own !== undefined) decimals = own;
    if (p.decimals !== undefined && own !== undefined && p.decimals !== own) {
      throw new ReadRefused(
        `--decimals ${p.decimals} does not match the token: it reports ${own} decimals. Nothing was checked or sent. Leave --decimals out (the token's own number is read from the chain and used), or pass ${own}.`,
      );
    }
    smart = { batchContracts: p.batchContract ? [p.batchContract] : [] };
    const state = read;
    const refused = policyPayeeRefusal(p.lines, state.rules);
    if (refused !== undefined) throw new ReadRefused(refused);
    const rule = state.rules.find((r) => r.id === (p.rule ?? 0));
    const wrong = ruleTokenRefusal(rule, token);
    if (wrong !== undefined) throw new ReadRefused(wrong);
    const room = rule && hasLimit(rule) ? state.headroom?.[rule.id] : undefined;
    if (room) {
      smart = { ...smart, headroom: { headroom: room, token } };
    }
  }
  const window = parseLookalikeWindow(p.lookalike);
  const baseReserve = p.kind === "classic" ? await readBaseReserve(needHorizon(env)) : undefined;
  const report = evaluatePreflight(
    {
      kind: p.kind,
      treasury: p.treasury,
      lines: p.lines,
      networkPassphrase: passphrase,
      allowCreate: p.allowCreate === true,
      ...(p.createsAccounts ? { createsAccounts: p.createsAccounts } : {}),
      known: known.known,
      ...(dust.suspects.length > 0 ? { dustSenders: dust.suspects } : {}),
      ...(window ? { lookalike: window } : {}),
      ...(p.label ? { label: p.label } : {}),
      ...(p.treasuryFee !== undefined ? { treasuryFee: p.treasuryFee } : {}),
      ...(baseReserve !== undefined ? { baseReserve } : {}),
      ...(smart ? { smart } : {}),
    },
    facts,
  );
  const body = renderPreflight(report, {
    ...(p.label ? { label: p.label } : {}),
    ...(env.surface ? { surface: env.surface } : {}),
  });
  return {
    report,
    facts,
    notes,
    text: [...notes.map((n) => `NOTE  ${n}`), body].join("\n"),
    decimals,
    ...(token ? { token } : {}),
  };
}

/** The open classic proposals of a treasury as slot chunks, with the account's current sequence number. */
export async function openSlots(
  env: PayoutEnv,
  treasury: string,
  /** Also read the proposals that were cancelled (invalidated) but whose signed transactions are still valid: they hold their numbers until they expire. */
  opts: { readonly withClosed?: boolean } = {},
): Promise<{
  readonly chunks: SlotChunk[];
  readonly accountSequence: bigint;
  /** True when the treasury has more proposals than are read; the chunks are the first ones only. */
  readonly truncated: boolean;
}> {
  const account = await loadClassicAccount(needHorizon(env), treasury);
  const accountSequence = BigInt(account.sequence);
  const chunks: SlotChunk[] = [];
  let truncated = false;
  const read = async (
    status: "open" | readonly ProposalStatus[],
    closed: boolean,
  ): Promise<void> => {
    const list = await env.client().listAll(treasury, { status });
    truncated ||= list.truncated;
    for (const item of list.items) {
      const view = await env.client().get(item.id);
      env.progress?.();
      if (view.unchanged) continue;
      const p = view.view.proposal;
      if (p.kind !== "classic") continue;
      for (const c of p.chunks) {
        if (!isClassicChunk(c.signable)) continue;
        const sequence = BigInt(c.signable.sequence);
        if (closed && (c.state === "executed" || sequence <= accountSequence)) continue;
        chunks.push({
          proposal: p.id,
          chunk: c.index + 1,
          sequence,
          maxTime: c.signable.maxTime,
          state: c.state,
          ...(closed ? { closed: true } : {}),
        });
      }
    }
  };
  await read("open", false);
  if (opts.withClosed) await read(["invalidated"], true);
  return { chunks, accountSequence, truncated };
}

/** The fee a classic proposal carries, chosen when it is made, with the sentence that says where it came from. */
export async function chooseClassicFee(
  env: PayoutEnv,
  text: string | undefined,
  operations: number,
): Promise<{ readonly baseFee: string; readonly note: string }> {
  if (text !== undefined) parseFeeText(text);
  const chosen = await chooseInnerFee(needHorizon(env), text);
  return {
    baseFee: chosen.baseFee,
    note: `${describeFee(BigInt(chosen.baseFee) * BigInt(operations), operations)} (Signed fee: ${chosen.basis}.)`,
  };
}

function parseFeeText(text: string): void {
  try {
    parseBaseFee(text);
  } catch (e) {
    throw new ReadRefused(e instanceof Error ? e.message : String(e));
  }
}

export interface PrepareInput {
  readonly kind: "classic" | "smart";
  readonly treasury: string;
  readonly lines: readonly PayeeLine[];
  /**
   * The proposer's id as the proposal records it: a G address, or a passkey's signer id. A function
   * is asked only after the preflight passed, so a person is never asked for a key for a list that is refused.
   */
  readonly creator: string | (() => string | Promise<string>);
  readonly allowCreate?: boolean;
  /** Smart: the context rule that approves payouts (default 0). */
  readonly rule?: number;
  readonly batchContract?: string;
  readonly batchRule?: number;
  /** The decimals the person expects of the token: refused when the token says otherwise. */
  readonly decimals?: number;
  readonly lookalike?: string;
  readonly label?: string;
  /** Classic: the fee per operation in stroops, as text; absent for the network's recent median. */
  readonly fee?: string;
  /** Classic: build on the sequence numbers after the open proposals' instead of the next free ones. */
  readonly afterOpen?: boolean;
}

/** What the person is shown and confirms on, and the proposal to post. */
export interface Prepared {
  readonly run: PreflightRun;
  /** The fee sentence of a classic proposal, said before the report. */
  readonly feeNote?: string;
  /** Said after the report: the classic sequence number notes. */
  readonly notes: readonly string[];
  /** Absent when the preflight blocked the list. */
  readonly proposal?: Proposal;
  /** The balance check's lines (smart), the same the command line prints. */
  readonly balanceLines: readonly string[];
  /** Why a typed confirmation is forced, beyond what the decode says. */
  readonly reasons: readonly string[];
  /** Payees this treasury has never paid, in full. */
  readonly firstPayees: readonly string[];
  /** "Totals: ..." as the command line prints it. */
  readonly totals: string;
  /** The classic fee in stroops per operation, when the proposal is classic. */
  readonly classicFee?: string;
}

/** The sentence that says a blocked list created nothing. */
export const blockedSentence = (run: PreflightRun): string =>
  `${run.report.failures} blocked line${run.report.failures === 1 ? "" : "s"}: nothing was created. Fix or remove them and run the same command again.`;

/** Why a label cannot be kept with a proposal, or undefined: the pool refuses the same ones, so a draft that passed here is not refused only after it was signed. */
export function labelProblem(label: string): string | undefined {
  if (label.length > POOL_LIMITS.label) {
    return `A label is at most ${POOL_LIMITS.label} characters.`;
  }
  if (hasControls(label)) {
    return "A label is plain text on one line: it may not hold control characters, line breaks or invisible direction marks.";
  }
  return undefined;
}

/**
 * Check a payout against the chain and draft it: the one path the command line and the web page take.
 * A list the preflight blocks comes back without a proposal; the caller shows the report and stops.
 * A list the draft itself refuses (a spending room, a recipient) throws its own plain error.
 */
export async function preparePayout(env: PayoutEnv, input: PrepareInput): Promise<Prepared> {
  const { kind, treasury, lines } = input;
  const bad = input.label === undefined ? undefined : labelProblem(input.label);
  if (bad) throw new InputRefused(bad);
  // One token per smart payout: a mixed list is refused before the chain is asked anything.
  if (kind === "smart") smartPayoutOf(lines, env.network.passphrase, 7);
  const fee = kind === "classic" ? await chooseClassicFee(env, input.fee, lines.length) : undefined;
  const run = await preflightPayout(env, {
    kind,
    treasury,
    lines,
    allowCreate: input.allowCreate === true,
    ...(input.rule !== undefined ? { rule: input.rule } : {}),
    ...(input.batchContract ? { batchContract: input.batchContract } : {}),
    ...(input.decimals !== undefined ? { decimals: input.decimals } : {}),
    ...(input.lookalike ? { lookalike: input.lookalike } : {}),
    ...(fee ? { treasuryFee: BigInt(fee.baseFee) * BigInt(lines.length) } : {}),
  });
  const common = {
    run,
    ...(fee ? { feeNote: fee.note } : {}),
  };
  if (!run.report.ok) {
    return { ...common, notes: [], balanceLines: [], reasons: [], firstPayees: [], totals: "" };
  }
  const creator = typeof input.creator === "string" ? input.creator : await input.creator();
  const decimals = run.decimals;
  const create = new Set(run.report.create);
  const reasons: string[] = run.report.payees
    .filter((x) => x.severity === "critical")
    .map((x) => x.message);
  const firstPayees = [
    ...new Set(run.report.payees.filter((x) => x.code === "first-payment").map((x) => x.address)),
  ];
  const now = env.now();
  const notes: string[] = [];
  let proposal: Proposal;
  let balanceLines: string[] = [];
  if (kind === "smart") {
    const smart = smartPayoutOf(lines, env.network.passphrase, decimals);
    const drafted = await createSmartPayoutChecked(needRpc(env), env.network, {
      account: treasury,
      creator,
      sourceAccount: TESTNET_READ_SOURCE,
      token: smart.token,
      lines: smart.lines,
      payoutRuleId: input.rule ?? 0,
      ...(input.batchContract
        ? { batch: { contract: input.batchContract, ruleId: input.batchRule ?? 0 } }
        : {}),
      now,
      directory: TESTNET_POLICIES,
      units: NATIVE_UNITS,
      // A payout that fits only after the approvals expire is refused here, never allowed.
      allowFitsLater: false,
      ...(input.label ? { label: input.label } : {}),
    });
    proposal = drafted.proposal;
    balanceLines = describeBalanceCheck(drafted.balances);
  } else {
    const horizon = needHorizon(env);
    const acct = await loadClassicAccount(horizon, treasury);
    const open = await openSlots(env, treasury);
    let accountSequence = acct.sequence;
    const needed = planClassicChunks(lines).length;
    if (input.afterOpen === true) {
      accountSequence = highestOpen(open.chunks, BigInt(acct.sequence), now).toString();
      if (accountSequence !== acct.sequence) {
        notes.push(
          `Built on sequence numbers after the open proposals' (from ${BigInt(accountSequence) + 1n}): it waits for the numbers before, and cannot run if one of those proposals is abandoned.`,
        );
      }
    } else {
      const clash = slotCollision(open.chunks, BigInt(acct.sequence), needed, now);
      if (clash) {
        notes.push(clash.message);
        reasons.push("it uses a sequence number another open proposal already holds");
      }
    }
    proposal = composeClassicPayout({
      ...(fee ? { baseFee: fee.baseFee } : {}),
      account: treasury,
      creator,
      accountSequence,
      lines,
      create,
      networkPassphrase: env.network.passphrase,
      network: env.network.name,
      now,
      ...(input.label ? { label: input.label } : {}),
    }).proposal;
  }
  const totals = `Totals: ${totalsOf(lines, decimals)
    .map((t) => t.text)
    .join(", ")} to ${lines.length} payee${lines.length === 1 ? "" : "s"}.`;
  return {
    ...common,
    notes,
    proposal,
    balanceLines,
    reasons,
    firstPayees,
    totals,
    ...(fee ? { classicFee: fee.baseFee } : {}),
  };
}

/** What the pool said when a payout was posted, in the words both front ends use. */
export function postedSummary(
  posted: { readonly proposal: Pick<Proposal, "id" | "status">; readonly number?: number },
  chunks: number,
): string {
  return `Posted proposal ${posted.proposal.id}${posted.number === undefined ? "" : ` (#${posted.number} in this pool, which numbers it itself: the number is not signed)`} (${posted.proposal.status}, ${chunks} chunk${chunks === 1 ? "" : "s"}).`;
}
