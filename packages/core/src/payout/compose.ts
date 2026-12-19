import { Asset, Memo, Operation, StrKey, type xdr } from "@stellar/stellar-sdk";
import {
  describeRecipient,
  type PayoutLine,
  PayoutRefused,
  splitIntoChunks,
} from "../accounts/payout.js";
import { MAX_CLASSIC_OPERATIONS } from "../classic/proposal.js";
import { type ClassicCreateParams, createClassicProposal } from "../proposals/create.js";
import type { Proposal } from "../proposals/model.js";
import {
  assetKey,
  assetLabel,
  formatAmount,
  memoKey,
  type PayeeAsset,
  type PayeeLine,
  type PayeeMemo,
  parseAmount,
  tokenContractOf,
} from "./list.js";

export interface AssetTotal {
  readonly asset: PayeeAsset;
  /** Base units (seven places). */
  readonly units: bigint;
  readonly count: number;
  /** For example "1,240.5 XLM"; no thousands separators in the machine form, so this is for people. */
  readonly text: string;
}

/** What the list pays in each asset, in the order the assets first appear. */
export function totalsOf(lines: readonly PayeeLine[], decimals = 7): AssetTotal[] {
  const map = new Map<string, { asset: PayeeAsset; units: bigint; count: number }>();
  for (const l of lines) {
    const k = assetKey(l.asset);
    const cur = map.get(k) ?? { asset: l.asset, units: 0n, count: 0 };
    cur.units += parseAmount(l.amount, decimals);
    cur.count++;
    map.set(k, cur);
  }
  return [...map.values()].map((t) => ({
    ...t,
    text: `${formatAmount(t.units, decimals)} ${t.asset.kind === "native" ? "XLM" : assetLabel(t.asset)}`,
  }));
}

export interface ClassicChunkPlan {
  readonly memo?: PayeeMemo;
  readonly lines: readonly PayeeLine[];
}

/**
 * Chunk a list for a classic treasury: a transaction holds one memo, so payees are grouped by memo
 * (in order of first appearance, and in the order given inside a group), then each group is cut
 * into transactions of at most 100 operations.
 */
export function planClassicChunks(lines: readonly PayeeLine[]): ClassicChunkPlan[] {
  const groups = new Map<string, { memo?: PayeeMemo; lines: PayeeLine[] }>();
  for (const l of lines) {
    const k = memoKey(l.memo);
    const g = groups.get(k) ?? { ...(l.memo ? { memo: l.memo } : {}), lines: [] };
    g.lines.push(l);
    groups.set(k, g);
  }
  const out: ClassicChunkPlan[] = [];
  for (const g of groups.values()) {
    for (const part of splitIntoChunks(g.lines, MAX_CLASSIC_OPERATIONS)) {
      out.push({ ...(g.memo ? { memo: g.memo } : {}), lines: part });
    }
  }
  return out;
}

const sdkAsset = (a: PayeeAsset): Asset => {
  if (a.kind === "native") return Asset.native();
  if (a.kind === "issued") return new Asset(a.code, a.issuer);
  throw new Error("A classic payment cannot name a token contract");
};

/**
 * Payment operations for lines. The first native line whose destination is in `create` becomes a
 * createAccount (the destination does not exist yet); any other line is a payment, including a
 * later line to the same destination (it exists by then). `created` remembers the destinations
 * already created by earlier transactions of the same payout, so a second createAccount for one
 * account is never emitted.
 */
export function classicOperationsOf(
  lines: readonly PayeeLine[],
  create: ReadonlySet<string> = new Set(),
  created: Set<string> = new Set(),
): xdr.Operation[] {
  return lines.map((l) => {
    if (l.asset.kind === "native" && create.has(l.to) && !created.has(l.to)) {
      if (!StrKey.isValidEd25519PublicKey(l.to)) {
        throw new Error(
          `Line ${l.line}: an account can only be created at a G address, not ${l.to}.`,
        );
      }
      created.add(l.to);
      return Operation.createAccount({ destination: l.to, startingBalance: l.amount });
    }
    return Operation.payment({ destination: l.to, asset: sdkAsset(l.asset), amount: l.amount });
  });
}

const toMemo = (m: PayeeMemo | undefined): Memo | undefined => {
  if (!m) return undefined;
  if (m.type === "text") return Memo.text(m.value);
  if (m.type === "id") return Memo.id(m.value);
  return Memo.hash(m.value);
};

export interface ComposeClassicParams
  extends Omit<ClassicCreateParams, "groups" | "memo" | "memos"> {
  readonly lines: readonly PayeeLine[];
  /** Destinations (G addresses) to create with a native line, because they do not exist yet. */
  readonly create?: ReadonlySet<string>;
}

/** One proposal for a classic payee list: grouped by memo, at most 100 operations per transaction. */
export function composeClassicPayout(p: ComposeClassicParams): {
  readonly proposal: Proposal;
  readonly plan: readonly ClassicChunkPlan[];
} {
  if (p.lines.length === 0) throw new Error("The payout has no recipients");
  for (const l of p.lines) describeRecipient(l.to);
  const plan = planClassicChunks(p.lines);
  const { lines: _lines, create, ...rest } = p;
  const created = new Set<string>();
  const proposal = createClassicProposal({
    ...rest,
    groups: plan.map((c) => classicOperationsOf(c.lines, create, created)),
    memos: plan.map((c) => toMemo(c.memo)),
  });
  return { proposal, plan };
}

/**
 * A smart payout moves one token: the rule that approves it names that token and its limit, and a
 * call tree of mixed tokens would be several proposals. Several assets in one list are refused with
 * the way out, not split silently.
 */
export function smartPayoutOf(
  lines: readonly PayeeLine[],
  networkPassphrase: string,
  decimals = 7,
): { readonly token: string; readonly lines: readonly PayoutLine[] } {
  const keys = new Set(lines.map((l) => assetKey(l.asset)));
  if (keys.size > 1) {
    const list = totalsOf(lines, decimals)
      .map((t) => t.text)
      .join(", ");
    throw new PayoutRefused([
      `A smart treasury payout moves one token (the rule that approves it names the token and its limit), but this list pays ${list}. Put each asset in its own list and propose them one after the other.`,
    ]);
  }
  const first = lines[0];
  if (!first) throw new PayoutRefused(["The payout has no recipients."]);
  return {
    token: tokenContractOf(first.asset, networkPassphrase),
    lines: lines.map((l) => ({ to: l.to, amount: parseAmount(l.amount, decimals) })),
  };
}
