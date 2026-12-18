import { Asset } from "@stellar/stellar-sdk";
import {
  checkPayoutFits,
  formatUnits,
  type Headroom,
  type UnitFormat,
} from "../accounts/headroom.js";
import { checkRecipients, describeRecipient, type RecipientInfo } from "../accounts/payout.js";
import { checkPayees, type KnownPayee, type PayeeFinding } from "./book.js";
import { BASE_RESERVE, type ChainFacts, trustKey } from "./facts.js";
import {
  assetKey,
  assetLabel,
  formatAmount,
  type PayeeAsset,
  type PayeeLine,
  parseAmount,
} from "./list.js";

/**
 * Preflight: for every payee, will this payment succeed if it ran now? The rules are pure functions of
 * the payout and a snapshot of the chain (facts.ts); every message describes what testnet was seen
 * to do in that case (the table of observations is in the project notes), not what is assumed.
 *
 * A "fail" blocks creation until the line is fixed or removed. Everything here is advisory until the
 * transaction runs: an account can be created, funded or frozen between the check and the execution,
 * so preflight runs again before execution and the enforcing simulation has the last word on smart payouts.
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

export interface PreflightInput {
  readonly kind: "classic" | "smart";
  readonly treasury: string;
  readonly lines: readonly PayeeLine[];
  readonly networkPassphrase: string;
  /** Let a native payment to a missing account create it. Without it such a line fails. */
  readonly allowCreate?: boolean;
  /** Destinations the transactions already made create (createAccount): checked again at execution, when the account may exist by now. */
  readonly createsAccounts?: ReadonlySet<string>;
  /** "Line" for a file, "Payee" for command-line entries. */
  readonly label?: string;
  readonly known?: readonly KnownPayee[];
  /** Addresses that only ever sent this treasury dust (from its books): never a safe payee. */
  readonly dustSenders?: readonly string[];
  /** How many leading and trailing characters make two addresses look alike. The defaults are the ones people read. */
  readonly lookalike?: { readonly head: number; readonly tail: number };
  readonly smart?: {
    readonly batchContracts?: readonly string[];
    /** Live headroom of the payout rule when it carries a spending limit, with how to print its token. */
    readonly headroom?: {
      readonly headroom: Headroom;
      readonly unit?: UnitFormat;
      readonly token: string;
    };
    /** Decimals of non-standard tokens by contract; seven by default. */
    readonly decimals?: Readonly<Record<string, number>>;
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
  "This is what the chain says now. It is advisory until the transaction runs: an account can be created, funded, frozen or closed in between, so the check runs again before execution.";

/** The smallest balance a new account can start with: two base reserves. */
export const MIN_NEW_ACCOUNT = 2n * BASE_RESERVE;

const AUTH_REQUIRED = 1;
const AUTHORIZED = 1;
const MAINTAIN_ONLY = 2;

const short = (a: string): string => `${a.slice(0, 6)}...${a.slice(-6)}`;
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

function unitsOf(line: PayeeLine, input: PreflightInput): bigint {
  const dec =
    line.asset.kind === "contract" ? (input.smart?.decimals?.[line.asset.contract] ?? 7) : 7;
  return parseAmount(line.amount, dec);
}

const tokenOf = (line: PayeeLine, passphrase: string): string => {
  if (line.asset.kind === "contract") return line.asset.contract;
  return (
    line.asset.kind === "native" ? Asset.native() : new Asset(line.asset.code, line.asset.issuer)
  ).contractId(passphrase);
};

/** Evaluate a payout against a snapshot of the chain. */
export function evaluatePreflight(input: PreflightInput, facts: ChainFacts): PreflightReport {
  const label = input.label ?? "Line";
  const create = new Set<string>();
  const verdicts: LineVerdict[] = [];
  const smartRefusals = new Map<number, string[]>();
  if (input.kind === "smart") {
    // Destinations that lose or loop funds are refused before anything else, by the same function the composer uses.
    const token = input.lines[0] ? tokenOf(input.lines[0], input.networkPassphrase) : "";
    const check = checkRecipients(
      {
        account: input.treasury,
        token,
        batchContracts: input.smart?.batchContracts ?? [],
      },
      input.lines.map((l) => ({ to: l.to, amount: 1n })),
    );
    for (const r of check.refusals) {
      const n = Number(/^Payment (\d+)/.exec(r)?.[1] ?? 0);
      const list = smartRefusals.get(n) ?? [];
      list.push(r);
      smartRefusals.set(n, list);
    }
  }
  input.lines.forEach((line, idx) => {
    const findings: PreflightFinding[] = [];
    let creates = false;
    let info: RecipientInfo | undefined;
    try {
      info = describeRecipient(line.to);
    } catch (e) {
      findings.push(f("fail", "bad-address", (e as Error).message));
    }
    const units = (() => {
      try {
        return unitsOf(line, input);
      } catch {
        return 0n;
      }
    })();
    for (const r of smartRefusals.get(idx + 1) ?? []) {
      findings.push(f("fail", "refused-destination", r.replace(/^Payment \d+ /, "")));
    }
    if (info) {
      const base = info.base;
      const eff = effectiveAsset(line, facts);
      const isAccount = info.kind === "account" || info.kind === "muxed-account";
      if (input.kind === "classic" && base === input.treasury) {
        findings.push(
          f(
            "fail",
            "to-treasury",
            `This pays the treasury itself (${short(base)}). It moves nothing and still costs a fee.`,
          ),
        );
      }
      if (isAccount) {
        const acct = facts.accounts.get(base) ?? null;
        if (eff === undefined) {
          findings.push(
            f(
              "info",
              "opaque-token",
              `This token is not a Stellar Asset Contract, so whether ${short(base)} can receive it is only known when the enforcing simulation runs.`,
            ),
          );
        } else if (eff.kind === "native") {
          if (!acct) {
            if (input.kind === "classic") {
              if (info.kind !== "account") {
                findings.push(
                  f(
                    "fail",
                    "no-account",
                    `${short(base)} does not exist yet, and an account can only be created at a G address, not through the muxed address ${short(line.to)}.`,
                  ),
                );
              } else if (!input.allowCreate) {
                findings.push(
                  f(
                    "fail",
                    "no-account",
                    `${short(base)} does not exist. A payment to a missing account is refused by the network (seen: op_no_destination). Pay it as an account creation instead (it needs at least ${xlm(MIN_NEW_ACCOUNT)}): allow account creation for this payout.`,
                  ),
                );
              } else if (units < MIN_NEW_ACCOUNT) {
                findings.push(
                  f(
                    "fail",
                    "below-minimum",
                    `${short(base)} does not exist and ${xlm(units)} is less than the ${xlm(MIN_NEW_ACCOUNT)} a new account needs (two base reserves; seen: op_low_reserve).`,
                  ),
                );
              } else {
                creates = true;
                create.add(base);
                findings.push(
                  f(
                    "info",
                    "creates-account",
                    `${short(base)} does not exist yet. This line creates it with ${xlm(units)} (a createAccount operation).`,
                  ),
                );
              }
            } else if (units < MIN_NEW_ACCOUNT) {
              findings.push(
                f(
                  "fail",
                  "below-minimum",
                  `${short(base)} does not exist and a transfer of ${xlm(units)} is less than the ${xlm(MIN_NEW_ACCOUNT)} a new account needs (seen: the transfer is refused below 1 XLM).`,
                ),
              );
            } else {
              findings.push(
                f(
                  "info",
                  "creates-account",
                  `${short(base)} does not exist yet. A transfer of at least ${xlm(MIN_NEW_ACCOUNT)} creates it (seen on testnet), so this payment brings the account into being with ${xlm(units)}.`,
                ),
              );
            }
          }
        } else if (eff.kind === "issued") {
          if (eff.issuer === base) {
            findings.push(
              f(
                "warning",
                "to-issuer",
                `${short(base)} is the issuer of ${eff.code}. Sending an asset back to its issuer takes it out of circulation; the network accepts it (seen). Make sure that is the intent.`,
              ),
            );
          } else if (!acct) {
            findings.push(
              f(
                "fail",
                "no-account",
                `${short(base)} does not exist, so it cannot hold ${eff.code}: an account must be created and add a trustline first (seen: ${input.kind === "classic" ? "op_no_destination" : "the transfer is refused"}).`,
              ),
            );
          } else {
            const t = facts.trust.get(trustKey(base, eff)) ?? null;
            if (!t) {
              findings.push(
                f(
                  "fail",
                  "no-trustline",
                  `${short(base)} has no trustline for ${eff.code} (issuer ${short(eff.issuer)}). It must add one before it can receive (seen: ${input.kind === "classic" ? "op_no_trust, and the whole transaction fails" : "the transfer is refused"}).`,
                ),
              );
            } else if ((t.flags & AUTHORIZED) === 0) {
              findings.push(
                f(
                  "fail",
                  "not-authorized",
                  (t.flags & MAINTAIN_ONLY) !== 0
                    ? `The ${eff.code} trustline of ${short(base)} is authorized to maintain liabilities only, so it cannot receive payments (seen: refused as not authorized).`
                    : `The ${eff.code} trustline of ${short(base)} is not authorized by the issuer: it was never approved, or it has been frozen since (seen: refused as not authorized).`,
                ),
              );
            } else if (t.limit - t.balance - t.buyingLiabilities < units) {
              const room = t.limit - t.balance - t.buyingLiabilities;
              findings.push(
                f(
                  "fail",
                  "line-full",
                  `${short(base)} trusts ${eff.code} up to ${formatAmount(t.limit)} and holds ${formatAmount(t.balance)}, so only ${formatAmount(room < 0n ? 0n : room)} more fits (seen: op_line_full).`,
                ),
              );
            }
          }
        }
        if (acct && input.createsAccounts?.has(base)) {
          findings.push(
            f(
              "fail",
              "already-exists",
              `${short(base)} exists now, but this transaction creates it. Creating an account that exists is refused by the network (seen: op_already_exists) and the whole transaction fails. Draft the payout again so it pays the account instead.`,
            ),
          );
        }
        if (facts.memoRequired.has(base) && !line.memo && info.kind !== "muxed-account") {
          findings.push(
            f(
              "fail",
              "memo-required",
              `${short(base)} asks senders for a memo (its data entry config.memo_required is 1, SEP-29). The network would accept the payment without one (seen), but the receiver could not tell who paid, so the line is blocked. ${input.kind === "classic" ? "Add a memo to the line, or pay a muxed M address." : "Pay a muxed M address instead: a smart payout has no memo."}`,
            ),
          );
        }
        if (info.kind === "muxed-account") {
          findings.push(
            f(
              "info",
              "muxed",
              `The muxed id ${info.muxId} labels the payment for ${short(base)} and counts as its memo.`,
            ),
          );
        }
        if (
          input.kind === "classic" &&
          (info.kind === "account" || info.kind === "muxed-account") &&
          facts.accounts.get(base)
        ) {
          // reserved for rules on the destination's own limits
        }
      } else {
        // A contract destination: smart payouts only.
        if (!facts.contracts.get(base)) {
          findings.push(
            f(
              "fail",
              "no-contract",
              `No contract exists at ${short(base)} on this network. A transfer there would succeed and credit an address nothing controls, so the funds could never be moved (seen).`,
            ),
          );
        } else if (eff?.kind === "issued") {
          const issuer = facts.accounts.get(eff.issuer);
          const tokenC = tokenOf(line, input.networkPassphrase);
          const held = facts.contractBalances.get(`${base}|${tokenC}`) ?? null;
          if (issuer && (issuer.flags & AUTH_REQUIRED) !== 0 && !held?.authorized) {
            findings.push(
              f(
                "fail",
                "contract-not-authorized",
                `The issuer of ${eff.code} requires authorization and this contract has no authorized balance of it, so the transfer is refused (seen: not authorized).`,
              ),
            );
          }
        }
      }
    }
    const status = findings.some((x) => x.severity === "fail")
      ? "fail"
      : findings.some((x) => x.severity === "warning" || x.severity === "critical")
        ? "warning"
        : "ok";
    verdicts.push({
      line: line.line,
      to: line.to,
      amount: line.amount,
      asset: assetKey(line.asset),
      status,
      findings,
      creates,
    });
  });

  const treasury = treasuryFindings(input, facts, create);
  const payees = checkPayees(
    input.lines,
    input.known ?? [],
    input.lookalike,
    new Set(input.dustSenders ?? []),
  );
  const failures =
    verdicts.filter((v) => v.status === "fail").length +
    treasury.filter((x) => x.severity === "fail").length;
  void label;
  return {
    lines: verdicts,
    treasury,
    payees,
    ok: failures === 0,
    failures,
    needsConfirmation: payees.some((p) => p.severity === "critical"),
    create,
    ledger: facts.ledger,
    advisory: ADVISORY,
  };
}

function treasuryFindings(
  input: PreflightInput,
  facts: ChainFacts,
  create: ReadonlySet<string>,
): PreflightFinding[] {
  const out: PreflightFinding[] = [];
  void create;
  const totals = new Map<string, { asset: PayeeAsset; units: bigint; token: string }>();
  for (const l of input.lines) {
    let units: bigint;
    try {
      units = unitsOf(l, input);
    } catch {
      continue;
    }
    const k = assetKey(l.asset);
    const cur = totals.get(k) ?? {
      asset: l.asset,
      units: 0n,
      token: tokenOf(l, input.networkPassphrase),
    };
    cur.units += units;
    totals.set(k, cur);
  }
  if (input.kind === "classic") {
    const acct = facts.accounts.get(input.treasury) ?? null;
    if (!acct) {
      out.push(
        f(
          "fail",
          "treasury-missing",
          `The treasury account ${short(input.treasury)} does not exist on this network.`,
        ),
      );
      return out;
    }
    const fee = 100n * BigInt(input.lines.length);
    const reserve =
      BigInt(2 + acct.numSubEntries + acct.numSponsoring - acct.numSponsored) * BASE_RESERVE;
    const spendable = acct.balance - reserve - acct.sellingLiabilities - fee;
    const nativeTotal = totals.get("XLM")?.units ?? 0n;
    if (nativeTotal > 0n) {
      if (nativeTotal > spendable) {
        out.push(
          f(
            "fail",
            "treasury-short",
            `The treasury can spend ${xlm(spendable < 0n ? 0n : spendable)} (balance ${xlm(acct.balance)}, minus its reserve of ${xlm(reserve)}, offers selling ${xlm(acct.sellingLiabilities)} and fees of ${xlm(fee)}) but this pays ${xlm(nativeTotal)} (seen: op_underfunded, and the whole transaction fails).`,
          ),
        );
      } else {
        out.push(
          f(
            "info",
            "treasury-ok",
            `The treasury can spend ${xlm(spendable)} after its reserve and fees; this pays ${xlm(nativeTotal)}.`,
          ),
        );
      }
    } else if (spendable < 0n) {
      out.push(
        f(
          "fail",
          "treasury-fee",
          `The treasury cannot pay the fee of ${xlm(fee)} above its reserve.`,
        ),
      );
    }
    for (const t of totals.values()) {
      if (t.asset.kind !== "issued") continue;
      const line = facts.trust.get(trustKey(input.treasury, t.asset)) ?? null;
      if (!line) {
        out.push(
          f(
            "fail",
            "treasury-no-trustline",
            `The treasury holds no ${t.asset.code} (it has no trustline for issuer ${short(t.asset.issuer)}).`,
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
            `The treasury holds ${formatAmount(available)} ${t.asset.code} available but this pays ${formatAmount(t.units)} (seen: op_underfunded).`,
          ),
        );
      } else {
        out.push(
          f(
            "info",
            "treasury-ok",
            `The treasury holds ${formatAmount(available)} ${t.asset.code}; this pays ${formatAmount(t.units)}.`,
          ),
        );
      }
    }
    return out;
  }
  for (const t of totals.values()) {
    const held = facts.tokenBalances.get(t.token);
    const unit = {
      decimals: t.asset.kind === "contract" ? (input.smart?.decimals?.[t.token] ?? 7) : 7,
      symbol: t.asset.kind === "native" ? "XLM" : t.asset.kind === "issued" ? t.asset.code : "",
    };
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
      const fit = checkPayoutFits(room.headroom, t.units, room.unit ?? unit);
      if (!fit.fits) out.push(f("fail", "over-limit", fit.message));
      else
        out.push(
          f(
            "info",
            "within-limit",
            `Within the spending limit: ${formatUnits(t.units, room.unit ?? unit)} of ${formatUnits(room.headroom.remaining, room.unit ?? unit)} free.`,
          ),
        );
    }
  }
  return out;
}

/** Plain text of a report, one block per failing or noteworthy line. Quiet lines are summarized. */
export function renderPreflight(r: PreflightReport, opts: { label?: string } = {}): string {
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
    `${r.lines.length} line${r.lines.length === 1 ? "" : "s"}: ${okCount} ready, ${r.failures} blocked${firsts ? `, ${firsts} first-time payee${firsts === 1 ? "" : "s"}` : ""}.${r.needsConfirmation ? " A look-alike or dust-sender payee needs your confirmation." : ""} ${r.advisory}`,
  );
  return out.join("\n");
}

export { assetLabel };
