import { Asset } from "@stellar/stellar-sdk";
import { checkPayoutFits, formatUnits, type Headroom } from "../accounts/headroom.js";
import { checkRecipients, describeRecipient, type RecipientInfo } from "../accounts/payout.js";
import { checkPayees, type KnownPayee, type PayeeFinding } from "./book.js";
import { BASE_RESERVE, type ChainFacts, trustKey } from "./facts.js";
import {
  assetKey,
  assetLabel,
  formatAmount,
  memoKey,
  type PayeeAsset,
  type PayeeLine,
  parseAmount,
} from "./list.js";

/**
 * Preflight: for every payee, will this payment succeed if it ran now? The rules are pure functions of
 * the payout and a snapshot of the chain (facts.ts); every message describes what testnet was seen
 * to do in that case (the table of observations is in the project notes), not what is assumed.
 *
 * A "fail" stops the commands that run this check (`propose`, `adopt` and `execute`; `execute` can be
 * told to skip it). Everything here is advisory until the transaction runs: an account can be
 * created, funded, frozen or closed between the check and the execution. The check runs again
 * before `carried execute` sends anything, and for a smart payout the enforcing simulation has the
 * last word. A proposal made by another tool is not checked until `execute` (or `adopt`) runs it.
 *
 * Several lines to one destination are judged together: one account creation per new account, and
 * the sum of the lines against a trustline's room.
 */

export type PreflightSeverity = "fail" | "critical" | "warning" | "info";

export interface PreflightFinding {
  readonly severity: PreflightSeverity;
  readonly code: string;
  readonly message: string;
}

export interface LineVerdict {
  readonly line: number;
  readonly to: string;
  readonly amount: string;
  readonly asset: string;
  readonly status: "ok" | "warning" | "fail";
  readonly findings: readonly PreflightFinding[];
  /** The destination does not exist and this line, as a createAccount, brings it into being. */
  readonly creates: boolean;
}

/** A dust sender with the reason it was flagged (a bare address has none). */
export type DustSenderInput = string | { readonly address: string; readonly reason: string };

export interface PreflightInput {
  readonly kind: "classic" | "smart";
  readonly treasury: string;
  readonly lines: readonly PayeeLine[];
  readonly networkPassphrase: string;
  /** Let a native payment to a missing account create it. Without it such a line fails. */
  readonly allowCreate?: boolean;
  /**
   * Destinations the transactions already made create (createAccount): when the payout is checked
   * again at execution, only these may be missing, and one that exists by now is refused.
   */
  readonly createsAccounts?: ReadonlySet<string>;
  /** "Line" for a file, "Payee" for command-line entries. */
  readonly label?: string;
  /**
   * Classic only: the fee in stroops the treasury itself would pay for these payments if the
   * transaction is sent as signed, the one the proposal's transactions carry (0 when it is known that
   * someone else's fee-bump pays). It is kept back from what the treasury can spend. Without it the
   * network minimum for each line is assumed.
   */
  readonly treasuryFee?: bigint;
  /** Classic: the network's base reserve in stroops, as it reads today; the public networks' 0.5 XLM when it was not read. */
  readonly baseReserve?: bigint;
  readonly known?: readonly KnownPayee[];
  /** Addresses that sent this treasury only dust (from its books), never paid by it: not a safe payee. */
  readonly dustSenders?: readonly DustSenderInput[];
  /** How many leading and trailing characters make two addresses look alike. The defaults are the ones people read. */
  readonly lookalike?: { readonly head: number; readonly tail: number };
  readonly smart?: {
    readonly batchContracts?: readonly string[];
    /** Live headroom of the payout rule when it carries a spending limit, and the token it counts. */
    readonly headroom?: {
      readonly headroom: Headroom;
      readonly token: string;
    };
  };
}

export interface PreflightReport {
  readonly lines: readonly LineVerdict[];
  /** Findings about the treasury's own funds and fees, per asset. */
  readonly treasury: readonly PreflightFinding[];
  readonly payees: readonly PayeeFinding[];
  /** No failing line and no failing treasury check. Payee look-alikes do not fail, they need confirmation. */
  readonly ok: boolean;
  readonly failures: number;
  readonly needsConfirmation: boolean;
  /** G addresses that the payout will create (native lines to missing accounts, createAccount allowed). */
  readonly create: ReadonlySet<string>;
  readonly ledger: number;
  readonly advisory: string;
}

export const ADVISORY =
  "This is what the chain says now. It is advisory until the transaction runs: an account can be created, funded, frozen or closed in between. The check runs again before carried execute sends anything.";

/** The same sentence for a page, which says what it sends with: Execute. */
export const ADVISORY_WEB = ADVISORY.replace("carried execute", "Execute");

/** The smallest balance a new account can start with: two base reserves. */
export const MIN_NEW_ACCOUNT = 2n * BASE_RESERVE;

const AUTH_REQUIRED = 1;
const AUTHORIZED = 1;
const MAINTAIN_ONLY = 2;

const xlm = (u: bigint): string => `${formatAmount(u)} XLM`;

const f = (severity: PreflightSeverity, code: string, message: string): PreflightFinding => ({
  severity,
  code,
  message,
});

function effectiveAsset(line: PayeeLine, facts: ChainFacts): PayeeAsset | undefined {
  if (line.asset.kind !== "contract") return line.asset;
  return facts.tokenAssets.get(line.asset.contract);
}

const tokenOf = (asset: PayeeAsset, passphrase: string): string => {
  if (asset.kind === "contract") return asset.contract;
  return (
    asset.kind === "native" ? Asset.native() : new Asset(asset.code, asset.issuer)
  ).contractId(passphrase);
};

/** The scale an asset's amounts are read with: seven for XLM and classic assets, the token's own (read from the chain) otherwise. */
function decimalsOf(asset: PayeeAsset, facts: ChainFacts): number | undefined {
  return asset.kind === "contract" ? facts.decimals.get(asset.contract) : 7;
}

/** A line with everything the rules need worked out once: the destination, the asset, the scale and the exact units. */
interface Prepared {
  readonly index: number;
  readonly line: PayeeLine;
  readonly info?: RecipientInfo;
  readonly eff: PayeeAsset | undefined;
  readonly decimals: number | undefined;
  /** Base units, or undefined when the amount cannot be read at the asset's scale (a finding says why). */
  readonly units: bigint | undefined;
  readonly amountText: string;
  readonly findings: PreflightFinding[];
}

function prepare(
  line: PayeeLine,
  index: number,
  input: PreflightInput,
  facts: ChainFacts,
): Prepared {
  const findings: PreflightFinding[] = [];
  let info: RecipientInfo | undefined;
  try {
    info = describeRecipient(line.to);
  } catch (e) {
    findings.push(f("fail", "bad-address", (e as Error).message));
  }
  const decimals = decimalsOf(line.asset, facts);
  let units: bigint | undefined;
  if (decimals === undefined) {
    findings.push(
      f(
        "fail",
        "decimals-unknown",
        `The token ${tokenOf(line.asset, input.networkPassphrase)} did not answer a read of its decimals, so "${line.amount}" cannot be turned into the token's own units. Nothing is guessed: a token with six decimals paid as if it had seven moves ten times too much.`,
      ),
    );
  } else if (line.units !== undefined) {
    units = line.units;
  } else {
    try {
      units = parseAmount(line.amount, decimals);
    } catch (e) {
      const places = (line.amount.split(".")[1] ?? "").length;
      findings.push(
        f(
          "fail",
          places > decimals ? "decimals-mismatch" : "bad-amount",
          places > decimals
            ? `"${line.amount}" has ${places} decimal places, but this token has ${decimals} decimals (read from the token itself). An amount is never rounded; write at most ${decimals} places. "100" means 100 whole tokens at the token's own scale.`
            : (e as Error).message,
        ),
      );
    }
  }
  const amountText =
    line.units !== undefined && decimals !== undefined
      ? formatAmount(line.units, decimals)
      : line.amount;
  return {
    index,
    line,
    ...(info ? { info } : {}),
    eff: effectiveAsset(line, facts),
    decimals,
    units,
    amountText,
    findings,
  };
}

/** The order the transactions run in: a classic transaction holds one memo, so lines are grouped by memo in order of first appearance. */
function runOrder(input: PreflightInput): number[] {
  const idx = input.lines.map((_, i) => i);
  if (input.kind !== "classic") return idx;
  const groups = new Map<string, number[]>();
  for (const i of idx) {
    const k = memoKey(input.lines[i]?.memo);
    groups.set(k, [...(groups.get(k) ?? []), i]);
  }
  return [...groups.values()].flat();
}

/** What the lines already judged have claimed, so later lines to the same destination are judged together with them. */
interface Running {
  /** G addresses a line creates: the first native line to a missing account, in run order. */
  readonly creator: Map<string, number>;
  /** Units already headed to a trustline (`G|asset`) by earlier lines. */
  readonly toTrustline: Map<string, bigint>;
  readonly create: Set<string>;
}

interface Env {
  readonly input: PreflightInput;
  readonly facts: ChainFacts;
  readonly label: string;
  readonly running: Running;
}

/** Destinations of a smart payout that lose or loop funds are refused before anything else, by the function the composer uses. */
function smartRefusals(input: PreflightInput): Map<number, string[]> {
  const out = new Map<number, string[]>();
  if (input.kind !== "smart") return out;
  // Each line is judged against its own token: a list may pay several.
  const byToken = new Map<string, number[]>();
  input.lines.forEach((l, i) => {
    const token = tokenOf(l.asset, input.networkPassphrase);
    byToken.set(token, [...(byToken.get(token) ?? []), i]);
  });
  for (const [token, indexes] of byToken) {
    const check = checkRecipients(
      { account: input.treasury, token, batchContracts: input.smart?.batchContracts ?? [] },
      indexes.map((i) => ({ to: input.lines[i]?.to ?? "", amount: 1n })),
    );
    for (const r of check.refusals) {
      const inGroup = Number(/^Payment (\d+)/.exec(r)?.[1] ?? 0);
      const n = (indexes[inGroup - 1] ?? -1) + 1;
      out.set(n, [...(out.get(n) ?? []), r.replace(/^Payment \d+/, `Payment ${n}`)]);
    }
  }
  return out;
}

/** A native payment to an account that does not exist: refused, or a creation, or the follow-up of an earlier creation. */
function missingNativeDestination(p: Prepared, info: RecipientInfo, env: Env): PreflightFinding[] {
  const { input, label, running } = env;
  const base = info.base;
  const units = p.units ?? 0n;
  if (input.kind !== "classic") {
    return units < MIN_NEW_ACCOUNT
      ? [
          f(
            "fail",
            "below-minimum",
            `${base} does not exist and a transfer of ${xlm(units)} is less than the ${xlm(MIN_NEW_ACCOUNT)} a new account needs (seen: the transfer is refused below 1 XLM).`,
          ),
        ]
      : [
          f(
            "info",
            "creates-account",
            `${base} does not exist yet. A transfer of at least ${xlm(MIN_NEW_ACCOUNT)} creates it (seen on testnet), so this payment brings the account into being with ${xlm(units)}.`,
          ),
        ];
  }
  if (info.kind !== "account") {
    return [
      f(
        "fail",
        "no-account",
        `${base} does not exist yet, and an account can only be created at a G address, not through the muxed address ${p.line.to}.`,
      ),
    ];
  }
  const earlier = running.creator.get(base);
  if (earlier !== undefined) {
    if (p.line.creates === true) {
      return [
        f(
          "fail",
          "created-twice",
          `${label} ${earlier} already creates ${base}; creating it a second time is refused by the network (seen: op_already_exists) and the whole transaction fails. Draft the payout again so the second line pays the account.`,
        ),
      ];
    }
    return [
      f(
        "info",
        "created-earlier",
        `${base} does not exist yet; ${label.toLowerCase()} ${earlier} of this payout creates it first, in the same run, and this payment follows it.`,
      ),
    ];
  }
  const mayCreate =
    p.line.creates === true ||
    (p.line.creates === undefined &&
      (input.allowCreate === true || input.createsAccounts?.has(base) === true));
  if (!mayCreate) {
    return [
      f(
        "fail",
        "no-account",
        input.createsAccounts
          ? `${base} does not exist now (it may have been closed since the proposal was drafted), and this transaction pays it instead of creating it. A payment to a missing account is refused by the network (seen: op_no_destination) and the whole transaction fails. Draft the payout again.`
          : `${base} does not exist. A payment to a missing account is refused by the network (seen: op_no_destination). Pay it as an account creation instead (it needs at least ${xlm(MIN_NEW_ACCOUNT)}): allow account creation for this payout.`,
      ),
    ];
  }
  if (units < MIN_NEW_ACCOUNT) {
    return [
      f(
        "fail",
        "below-minimum",
        `${base} does not exist and ${xlm(units)} is less than the ${xlm(MIN_NEW_ACCOUNT)} a new account needs (two base reserves; seen: op_low_reserve).`,
      ),
    ];
  }
  running.creator.set(base, p.line.line);
  running.create.add(base);
  return [
    f(
      "info",
      "creates-account",
      `${base} does not exist yet. This line creates it with ${xlm(units)} (a createAccount operation).`,
    ),
  ];
}

/** An issued asset to a G address: the account, its trustline, its authorization and the room left on it (all lines to it together). */
function issuedDestination(
  p: Prepared,
  info: RecipientInfo,
  eff: Extract<PayeeAsset, { kind: "issued" }>,
  env: Env,
): PreflightFinding[] {
  const { input, facts, label, running } = env;
  const base = info.base;
  const acct = facts.accounts.get(base) ?? null;
  if (eff.issuer === base) {
    return [
      f(
        "warning",
        "to-issuer",
        `${base} is the issuer of ${eff.code}. Sending an asset back to its issuer takes it out of circulation; the network accepts it (seen). Make sure that is the intent.`,
      ),
    ];
  }
  if (!acct) {
    return [
      f(
        "fail",
        "no-account",
        `${base} does not exist, so it cannot hold ${eff.code}: an account must be created and add a trustline first (seen: ${input.kind === "classic" ? "op_no_destination" : "the transfer is refused"}).`,
      ),
    ];
  }
  const t = facts.trust.get(trustKey(base, eff)) ?? null;
  if (!t) {
    return [
      f(
        "fail",
        "no-trustline",
        `${base} has no trustline for ${eff.code} (issuer ${eff.issuer}). It must add one before it can receive (seen: ${input.kind === "classic" ? "op_no_trust, and the whole transaction fails" : "the transfer is refused"}).`,
      ),
    ];
  }
  if ((t.flags & AUTHORIZED) === 0) {
    return [
      f(
        "fail",
        "not-authorized",
        (t.flags & MAINTAIN_ONLY) !== 0
          ? `The ${eff.code} trustline of ${base} is authorized to maintain liabilities only, so it cannot receive payments (seen: refused as not authorized).`
          : `The ${eff.code} trustline of ${base} is not authorized by the issuer: it was never approved, or it has been frozen since (seen: refused as not authorized).`,
      ),
    ];
  }
  const key = trustKey(base, eff);
  const before = running.toTrustline.get(key) ?? 0n;
  const after = before + (p.units ?? 0n);
  running.toTrustline.set(key, after);
  const room = t.limit - t.balance - t.buyingLiabilities;
  if (p.units !== undefined && room < after) {
    const together =
      before > 0n
        ? ` (the lines before it to the same payee already take ${formatAmount(before)} ${eff.code}, so ${label.toLowerCase()} ${p.line.line} would need ${formatAmount(after)} ${eff.code})`
        : "";
    return [
      f(
        "fail",
        "line-full",
        `${base} trusts ${eff.code} up to ${formatAmount(t.limit)} and holds ${formatAmount(t.balance)} ${eff.code}, so only ${formatAmount(room < 0n ? 0n : room)} ${eff.code} more fits${together} (seen: op_line_full).`,
      ),
    ];
  }
  return [];
}

/** A payment to a G address, by what the destination can hold. */
function accountDestination(p: Prepared, info: RecipientInfo, env: Env): PreflightFinding[] {
  const { input, facts } = env;
  const base = info.base;
  const acct = facts.accounts.get(base) ?? null;
  const out: PreflightFinding[] = [];
  const eff = p.eff;
  if (eff === undefined) {
    out.push(
      f(
        "info",
        "opaque-token",
        `This token is not a Stellar Asset Contract, so whether ${base} can receive it is only known when the enforcing simulation runs.`,
      ),
    );
  } else if (eff.kind === "native") {
    if (!acct) out.push(...missingNativeDestination(p, info, env));
  } else if (eff.kind === "issued") {
    out.push(...issuedDestination(p, info, eff, env));
  }
  if (acct && input.createsAccounts?.has(base) && p.line.creates !== false) {
    out.push(
      f(
        "fail",
        "already-exists",
        `${base} exists now, but this transaction creates it. Creating an account that exists is refused by the network (seen: op_already_exists) and the whole transaction fails. Draft the payout again so it pays the account instead.`,
      ),
    );
  }
  if (facts.memoRequired.has(base) && !p.line.memo && info.kind !== "muxed-account") {
    out.push(
      f(
        "fail",
        "memo-required",
        `${base} asks senders for a memo (its data entry config.memo_required is 1, SEP-29). The network would accept the payment without one (seen), but the receiver could not tell who paid, so the line is blocked. ${input.kind === "classic" ? "Add a memo to the line, or pay a muxed M address." : "Pay a muxed M address instead: a smart payout has no memo."}`,
      ),
    );
  }
  if (info.kind === "muxed-account") {
    out.push(
      f(
        "info",
        "muxed",
        `The muxed id ${info.muxId} labels the payment for ${base} and counts as its memo.`,
      ),
    );
  }
  return out;
}

/** A transfer to a contract address: smart payouts only. */
function contractDestination(p: Prepared, info: RecipientInfo, env: Env): PreflightFinding[] {
  const { facts, input } = env;
  const base = info.base;
  if (!facts.contracts.get(base)) {
    return [
      f(
        "fail",
        "no-contract",
        `No contract exists at ${base} on this network. A transfer there would succeed and credit an address nothing controls, so the funds could never be moved (seen).`,
      ),
    ];
  }
  const eff = p.eff;
  if (eff?.kind === "issued") {
    const issuer = facts.accounts.get(eff.issuer);
    const tokenC = tokenOf(p.line.asset, input.networkPassphrase);
    const held = facts.contractBalances.get(`${base}|${tokenC}`) ?? null;
    if (issuer && (issuer.flags & AUTH_REQUIRED) !== 0 && !held?.authorized) {
      return [
        f(
          "fail",
          "contract-not-authorized",
          `The issuer of ${eff.code} requires authorization and this contract has no authorized balance of it, so the transfer is refused (seen: not authorized).`,
        ),
      ];
    }
  }
  return [];
}

/** Everything the chain says about one line, in the order the lines run. */
function checkLine(p: Prepared, refusals: readonly string[], env: Env): void {
  const { input } = env;
  for (const r of refusals) {
    p.findings.push(f("fail", "refused-destination", r.replace(/^Payment \d+ /, "")));
  }
  const info = p.info;
  if (!info) return;
  if (input.kind === "classic" && info.base === input.treasury) {
    p.findings.push(
      f(
        "fail",
        "to-treasury",
        `This pays the treasury itself (${info.base}). It moves nothing and still costs a fee.`,
      ),
    );
  }
  const isAccount = info.kind === "account" || info.kind === "muxed-account";
  p.findings.push(
    ...(isAccount ? accountDestination(p, info, env) : contractDestination(p, info, env)),
  );
}

const statusOf = (findings: readonly PreflightFinding[]): LineVerdict["status"] =>
  findings.some((x) => x.severity === "fail")
    ? "fail"
    : findings.some((x) => x.severity === "warning" || x.severity === "critical")
      ? "warning"
      : "ok";

/** Evaluate a payout against a snapshot of the chain. */
export function evaluatePreflight(input: PreflightInput, facts: ChainFacts): PreflightReport {
  const label = input.label ?? "Line";
  const refusals = smartRefusals(input);
  const env: Env = {
    input,
    facts,
    label,
    running: { creator: new Map(), toTrustline: new Map(), create: new Set() },
  };
  const prepared = input.lines.map((l, i) => prepare(l, i, input, facts));
  // Judged in the order the transactions run, reported in the order the person wrote the lines.
  for (const i of runOrder(input)) {
    const p = prepared[i] as Prepared;
    checkLine(p, refusals.get(i + 1) ?? [], env);
  }
  const verdicts: LineVerdict[] = prepared.map((p) => ({
    line: p.line.line,
    to: p.line.to,
    amount: p.amountText,
    asset: assetKey(p.eff ?? p.line.asset),
    status: statusOf(p.findings),
    findings: p.findings,
    creates: p.findings.some((x) => x.code === "creates-account") && input.kind === "classic",
  }));
  const treasury = treasuryFindings(input, facts, prepared);
  const dust = new Map<string, string>();
  for (const d of input.dustSenders ?? []) {
    if (typeof d === "string") dust.set(d, "");
    else dust.set(d.address, d.reason);
  }
  const payees = checkPayees(input.lines, input.known ?? [], input.lookalike, dust);
  const failures =
    verdicts.filter((v) => v.status === "fail").length +
    treasury.filter((x) => x.severity === "fail").length;
  return {
    lines: verdicts,
    treasury,
    payees,
    ok: failures === 0,
    failures,
    needsConfirmation: payees.some((p) => p.severity === "critical"),
    create: env.running.create,
    ledger: facts.ledger,
    advisory: ADVISORY,
  };
}

interface AssetTotal {
  readonly asset: PayeeAsset;
  readonly units: bigint;
  readonly token: string;
  readonly decimals: number;
}

/** What the readable lines pay in each asset. A line whose amount could not be read is already a finding of its own. */
function totalsByAsset(prepared: readonly Prepared[], input: PreflightInput): AssetTotal[] {
  const totals = new Map<string, AssetTotal>();
  for (const p of prepared) {
    if (p.units === undefined || p.decimals === undefined) continue;
    const k = assetKey(p.line.asset);
    const cur = totals.get(k);
    totals.set(k, {
      asset: p.line.asset,
      units: (cur?.units ?? 0n) + p.units,
      token: tokenOf(p.line.asset, input.networkPassphrase),
      decimals: p.decimals,
    });
  }
  return [...totals.values()];
}

function classicTreasuryFindings(
  input: PreflightInput,
  facts: ChainFacts,
  totals: readonly AssetTotal[],
): PreflightFinding[] {
  const out: PreflightFinding[] = [];
  const acct = facts.accounts.get(input.treasury) ?? null;
  if (!acct) {
    return [
      f(
        "fail",
        "treasury-missing",
        `The treasury account ${input.treasury} does not exist on this network.`,
      ),
    ];
  }
  const fee = input.treasuryFee ?? 100n * BigInt(input.lines.length);
  const unit = input.baseReserve ?? BASE_RESERVE;
  const reserve = BigInt(2 + acct.numSubEntries + acct.numSponsoring - acct.numSponsored) * unit;
  const spendable = acct.balance - reserve - acct.sellingLiabilities - fee;
  const nativeTotal = totals.find((t) => t.asset.kind === "native")?.units ?? 0n;
  if (nativeTotal > 0n) {
    if (nativeTotal > spendable) {
      out.push(
        f(
          "fail",
          "treasury-short",
          `The treasury can spend ${xlm(spendable < 0n ? 0n : spendable)} (balance ${xlm(acct.balance)}, minus its reserve of ${xlm(reserve)} at ${xlm(unit)} per entry, the network's base reserve${input.baseReserve === undefined ? " (the public networks' value today, not read)" : ""}, offers selling ${xlm(acct.sellingLiabilities)}${fee > 0n ? ` and ${xlm(fee)} kept back for the fee in case the transaction is sent as signed, without a fee-bump` : ""}) but this pays ${xlm(nativeTotal)} (seen: op_underfunded, and the whole transaction fails).`,
        ),
      );
    } else {
      out.push(
        f(
          "info",
          "treasury-ok",
          `The treasury can spend ${xlm(spendable)} after its reserve${fee > 0n ? ` and ${xlm(fee)} kept back for the fee in case the transaction is sent as signed, without a fee-bump` : ""}; this pays ${xlm(nativeTotal)}.`,
        ),
      );
    }
  } else if (spendable < 0n) {
    out.push(
      f(
        "fail",
        "treasury-fee",
        `The treasury cannot pay the fee of ${xlm(fee)} above its reserve, which it would owe if the transaction is sent as signed, without a fee-bump.`,
      ),
    );
  }
  for (const t of totals) {
    if (t.asset.kind !== "issued") continue;
    if (t.asset.issuer === input.treasury) {
      out.push(
        f(
          "info",
          "treasury-issuer",
          `The treasury issues ${t.asset.code}: paying it creates the ${formatAmount(t.units)} ${t.asset.code} and needs no balance and no trustline.`,
        ),
      );
      continue;
    }
    const line = facts.trust.get(trustKey(input.treasury, t.asset)) ?? null;
    if (!line) {
      out.push(
        f(
          "fail",
          "treasury-no-trustline",
          `The treasury holds no ${t.asset.code} (it has no trustline for issuer ${t.asset.issuer}).`,
        ),
      );
      continue;
    }
    if ((line.flags & AUTHORIZED) === 0) {
      out.push(
        f(
          "fail",
          "treasury-frozen",
          (line.flags & MAINTAIN_ONLY) !== 0
            ? `The issuer of ${t.asset.code} has set the treasury's trustline to maintain liabilities only, so the treasury cannot send it (seen: op_src_not_authorized, and the whole transaction fails).`
            : `The issuer of ${t.asset.code} has not authorized the treasury's trustline, or has frozen it: the treasury cannot send it (seen: op_src_not_authorized, and the whole transaction fails).`,
        ),
      );
      continue;
    }
    const available = line.balance - line.sellingLiabilities;
    if (t.units > available) {
      out.push(
        f(
          "fail",
          "treasury-short",
          `The treasury holds ${formatAmount(available)} ${t.asset.code} available but this pays ${formatAmount(t.units)} ${t.asset.code} (seen: op_underfunded).`,
        ),
      );
    } else {
      out.push(
        f(
          "info",
          "treasury-ok",
          `The treasury holds ${formatAmount(available)} ${t.asset.code}; this pays ${formatAmount(t.units)} ${t.asset.code}.`,
        ),
      );
    }
  }
  return out;
}

function smartTreasuryFindings(
  input: PreflightInput,
  facts: ChainFacts,
  totals: readonly AssetTotal[],
): PreflightFinding[] {
  const out: PreflightFinding[] = [];
  for (const t of totals) {
    const held = facts.tokenBalances.get(t.token);
    // A proposal names a token by its contract: the chain says which asset that contract wraps.
    const asset = facts.tokenAssets.get(t.token) ?? t.asset;
    const unit = {
      decimals: t.decimals,
      symbol: asset.kind === "issued" ? asset.code : assetLabel(asset),
    };
    const own = facts.contractBalances.get(`${input.treasury}|${t.token}`);
    if (asset.kind === "issued" && own && !own.authorized) {
      out.push(
        f(
          "fail",
          "treasury-frozen",
          `The issuer of ${asset.code} has not authorized the treasury's balance of it, or has frozen it: the treasury cannot send it (the transfer is refused as not authorized).`,
        ),
      );
    }
    if (held !== undefined && t.units > held) {
      out.push(
        f(
          "fail",
          "treasury-short",
          `The treasury holds ${formatUnits(held, unit)} but this pays ${formatUnits(t.units, unit)} (seen: the transfer is refused as insufficient).`,
        ),
      );
    } else if (held !== undefined) {
      out.push(
        f(
          "info",
          "treasury-ok",
          `The treasury holds ${formatUnits(held, unit)}; this pays ${formatUnits(t.units, unit)}.`,
        ),
      );
    }
    const room = input.smart?.headroom;
    if (room && room.token === t.token) {
      const fit = checkPayoutFits(room.headroom, t.units, unit);
      if (!fit.fits) out.push(f("fail", "over-limit", fit.message));
      else
        out.push(
          f(
            "info",
            "within-limit",
            `Within the spending limit: ${formatUnits(t.units, unit)} of ${formatUnits(room.headroom.remaining, unit)} free.`,
          ),
        );
    }
  }
  return out;
}

function treasuryFindings(
  input: PreflightInput,
  facts: ChainFacts,
  prepared: readonly Prepared[],
): PreflightFinding[] {
  const totals = totalsByAsset(prepared, input);
  return input.kind === "classic"
    ? classicTreasuryFindings(input, facts, totals)
    : smartTreasuryFindings(input, facts, totals);
}

/** Plain text of a report, one block per failing or noteworthy line. Quiet lines are summarized. */
export function renderPreflight(
  r: PreflightReport,
  opts: { label?: string; surface?: "command-line" | "web" } = {},
): string {
  const label = opts.label ?? "Line";
  const out: string[] = [];
  const bad = r.lines.filter((v) => v.status !== "ok");
  for (const v of bad) {
    out.push(
      `${v.status === "fail" ? "BLOCKED" : "NOTE"}  ${label} ${v.line}: ${v.amount} ${v.asset} to ${v.to}`,
    );
    for (const x of v.findings) {
      if (x.severity === "info" && v.status === "ok") continue;
      out.push(
        `  ${x.severity === "fail" ? "x" : x.severity === "critical" ? "!" : "-"} ${x.message}`,
      );
    }
  }
  const quietInfo = r.lines.filter((v) => v.status === "ok" && v.findings.length > 0);
  for (const v of quietInfo)
    for (const x of v.findings) out.push(`  ${label} ${v.line}: ${x.message}`);
  for (const x of r.treasury)
    out.push(`${x.severity === "fail" ? "BLOCKED" : "OK"}  Treasury: ${x.message}`);
  for (const p of r.payees) {
    if (p.severity === "info") continue;
    out.push(`${p.severity === "critical" ? "CRITICAL" : "NOTE"}  ${p.message}`);
  }
  const firsts = r.payees.filter((p) => p.code === "first-payment").length;
  const okCount = r.lines.filter((v) => v.status === "ok").length;
  out.push(
    `${r.lines.length} line${r.lines.length === 1 ? "" : "s"}: ${okCount} ready, ${r.failures} blocked${firsts ? `, ${firsts} first-time payee${firsts === 1 ? "" : "s"}` : ""}.${r.needsConfirmation ? " A look-alike or dust-sender payee needs your confirmation." : ""} ${opts.surface === "web" && r.advisory === ADVISORY ? ADVISORY_WEB : r.advisory}`,
  );
  return out.join("\n");
}
