import { short } from "../format.js";
import { formatAmount } from "../payout/list.js";
import {
  type AssetKey,
  type AssetMeta,
  assetMeta,
  type BooksTarget,
  type Coverage,
  type CoverageGap,
  type Movement,
  type MovementJson,
  movementToJson,
  type Opening,
} from "./types.js";

/** The balance the chain reports, with the ledger it was read at and where it was read. */
export interface ChainBalance {
  readonly asset: AssetKey;
  /** Base units, as a decimal string. */
  readonly balance: string;
  readonly ledger: number;
  /** Which endpoint answered, for the record. */
  readonly source: string;
  /** Set when the read failed or the contract is not a token: the reason, and no balance counts. */
  readonly error?: string;
  /**
   * The last ledger at which this balance changed, when the source says (Horizon does). A balance that
   * has not changed since the books' last ledger is the balance at that ledger, so the proof can be
   * made at the books' own ledger instead of waiting for them to reach the read ledger.
   */
  readonly stableSince?: number;
}

export type ProofStatus =
  | "holds"
  | "mismatch"
  | "unproven"
  | "unchecked"
  /** The treasury issued this asset: it has no balance of it, only an amount in circulation. */
  | "issuer"
  /** A token contract that is not a Stellar Asset Contract and not on the list this pool proves. */
  | "unverified";

export interface Proof {
  readonly status: ProofStatus;
  /** Plain words: what was proved, or exactly why it was not. */
  readonly text: string;
  /** Opening plus movements through `ledger`, in base units. */
  readonly computed: string;
  readonly chain?: ChainBalance;
  /** Chain minus computed, when both exist: what the movements fail to explain. */
  readonly difference?: string;
}

export interface StatementLine {
  readonly movement: MovementJson;
  /** The balance of this asset after the movement, from the opening. */
  readonly balanceAfter: string;
  readonly dust: boolean;
  /** Filled in by provenance and proposal linking. */
  readonly approvers?: readonly ApproverSummary[];
  readonly approversNote?: string;
  readonly proposal?: ProposalLink;
}

export interface ApproverSummary {
  readonly signer: string;
  /** How the signer was recognised: a key, a passkey, a delegated account. */
  readonly kind: string;
  readonly weight?: number;
  /** A passkey's name for a person ("passkey" and its check); the identity above stays the raw one. */
  readonly label?: string;
}

/**
 * An approver as a person reads it, the same naming the proposal page uses: a key's or a delegated
 * account's address as core's one shortener writes it, a passkey as "passkey" and its check. The
 * raw identity stays in `signer`, in the JSON and in the CSV's raw column.
 */
export function approverLabel(a: ApproverSummary): string {
  if (a.label !== undefined) return a.label;
  if (a.kind === "passkey") return `passkey (credential ${a.signer.replace(/^passkey:/, "")})`;
  return /^[GC][A-Z2-7]{55}$/.test(a.signer) ? short(a.signer) : a.signer;
}

export interface ProposalLink {
  readonly id: string;
  /** The pool's own running number for the proposal; it is not on the chain and not signed. */
  readonly number?: number;
}

export interface DustSender {
  readonly address: string;
  readonly count: number;
  readonly total: string;
}

export interface AssetStatement {
  readonly asset: AssetKey;
  readonly meta: AssetMeta;
  /** Balance at the opening, in base units. */
  readonly opening: string;
  readonly lines: readonly StatementLine[];
  readonly totals: {
    readonly received: string;
    readonly sent: string;
    readonly fees: string;
    /** Movements before the opening that the statement leaves out. */
    readonly beforeOpening: number;
  };
  readonly dust: {
    readonly threshold: string;
    readonly count: number;
    /** Always part of every sum above. */
    readonly total: string;
    readonly senders: readonly DustSender[];
  };
  readonly closing: string;
  readonly proof: Proof;
  /** Set for a token contract the books list but do not prove (see ProofStatus "unverified"). */
  readonly unverified?: true;
}

export interface Statement extends BooksTarget {
  readonly opening: Opening;
  readonly coverage: Coverage;
  /** Unix seconds this statement was built. */
  readonly builtAt: number;
  readonly assets: readonly AssetStatement[];
  /** True only when every asset's proof holds and nothing is missing. */
  readonly proven: boolean;
  /** What a reader must know before trusting the numbers. */
  readonly notes: readonly string[];
}

export interface StatementInput extends BooksTarget {
  readonly movements: readonly Movement[];
  readonly opening: Opening;
  readonly coverage: Coverage;
  readonly chain: readonly ChainBalance[];
  readonly builtAt: number;
  /** Decimals of token contracts, when read; classic assets are always seven. */
  readonly decimals?: Readonly<Record<AssetKey, number>>;
  /**
   * The chain list covers every asset the treasury holds (a classic account's balances), so an asset
   * missing from it is a balance of zero, not an unread one (a closed trustline).
   */
  readonly chainComplete?: boolean;
  /** Token contracts, other than Stellar Asset Contracts, whose balances this statement proves. */
  readonly verifiedTokens?: ReadonlySet<string>;
  /** Dust is an incoming transfer of at most this many units of the asset (default 0.001). */
  readonly dustAtMost?: (asset: AssetKey, decimals: number) => bigint;
  readonly notes?: readonly string[];
}

export const defaultDustAtMost = (_asset: AssetKey, decimals: number): bigint =>
  decimals >= 3 ? 10n ** BigInt(decimals - 3) : 1n;

const overlaps = (g: CoverageGap, from: number, to: number): boolean =>
  g.to >= from && g.from <= to;

export function gapText(g: CoverageGap): string {
  return `ledgers ${Math.max(1, g.from)} to ${g.to} (${g.reason})`;
}

/**
 * The first ledger the movements really cover: the books' own first ledger, moved past any gap that
 * starts at or before it, so the coverage line never claims a ledger the not-covered lines disown.
 */
export function coveredFrom(c: Coverage): number {
  let from = c.fromLedger;
  for (let moved = true; moved; ) {
    moved = false;
    for (const g of c.gaps) {
      if (g.from <= from && g.to >= from) {
        from = g.to + 1;
        moved = true;
      }
    }
  }
  return from;
}

/** The numbers in a movement's id: a transaction or operation order number, then the effect, event or fee within it. */
const ID_PARTS = /^(\d+)-(\d+|fee)(.*)$/;

function idParts(id: string): { order: bigint; within: bigint; rest: string } | undefined {
  const m = ID_PARTS.exec(id);
  if (!m) return undefined;
  // A transaction's fee is charged before anything its operations did.
  return {
    order: BigInt(m[1] as string),
    within: m[2] === "fee" ? -1n : BigInt(m[2] as string),
    rest: m[3] ?? "",
  };
}

const cmp = <T extends bigint | string>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Order movements as the ledger did: by ledger, then by the transaction, operation and effect
 * numbers inside the id, compared as numbers (Horizon's paging tokens are not padded, so as text
 * "-10" would come before "-2"). A row that is not one transaction's own, such as a folded one,
 * comes last in its ledger.
 */
export const byLedgerOrder = (a: Movement, b: Movement): number => {
  if (a.ledger !== b.ledger) return a.ledger - b.ledger;
  const x = idParts(a.id);
  const y = idParts(b.id);
  if (x && y) return cmp(x.order, y.order) || cmp(x.within, y.within) || cmp(x.rest, y.rest);
  if (x) return -1;
  if (y) return 1;
  return cmp(a.id, b.id);
};

/**
 * Build a statement: per asset, every movement after the opening with a running balance, the dust
 * bucket (shown apart, always counted), and the proof against the balance the chain reports. A
 * proof only says "holds" when nothing is missing, the opening is known and the chain's number
 * equals opening plus movements; any other outcome says which and why.
 */
export function buildStatement(input: StatementInput): Statement {
  const dustAt = input.dustAtMost ?? defaultDustAtMost;
  const open = input.opening;
  const keys = new Set<AssetKey>();
  for (const m of input.movements) keys.add(m.asset);
  for (const k of Object.keys(open.balances)) keys.add(k);
  for (const c of input.chain) keys.add(c.asset);
  const chainOf = new Map(input.chain.map((c) => [c.asset, c]));
  if (input.chainComplete) {
    const readAt = Math.max(0, ...input.chain.map((c) => c.ledger));
    const source = input.chain[0]?.source ?? "the chain";
    for (const k of keys) {
      if (!chainOf.has(k) && k !== "native") {
        chainOf.set(k, { asset: k, balance: "0", ledger: readAt, source, stableSince: 0 });
      }
    }
  }
  const notes: string[] = [...(input.notes ?? [])];

  const assets: AssetStatement[] = [];
  for (const asset of [...keys].sort(assetOrder)) {
    const decimals = input.decimals?.[asset] ?? assetMeta(asset).decimals;
    const meta = assetMeta(asset, decimals);
    const threshold = dustAt(asset, decimals);
    const chain = chainOf.get(asset);
    const asOf = chain && !chain.error ? chain.ledger : input.coverage.throughLedger;
    const all = input.movements.filter((m) => m.asset === asset).sort(byLedgerOrder);
    const before = all.filter((m) => m.ledger <= open.ledger);
    const within = all.filter((m) => m.ledger > open.ledger && m.ledger <= asOf);
    let running = BigInt(open.balances[asset] ?? "0");
    const openingUnits = running;
    let received = 0n;
    let sent = 0n;
    let fees = 0n;
    let dustTotal = 0n;
    let dustCount = 0;
    const senders = new Map<string, { count: number; total: bigint }>();
    // A token contract that is not an asset's own contract can be anything: any contract may emit
    // a transfer event that names the treasury. It is listed, never proved, never part of the dust guard.
    const unverified =
      asset.startsWith("contract:") && !input.verifiedTokens?.has(asset.slice("contract:".length));
    const lines: StatementLine[] = within.map((m) => {
      running += m.delta;
      const dust =
        !unverified &&
        m.kind === "transfer" &&
        m.delta > 0n &&
        m.bulk !== true &&
        (m.folded !== undefined || m.delta <= threshold);
      if (m.kind === "fee") fees += -m.delta;
      else if (m.delta > 0n) received += m.delta;
      else sent += -m.delta;
      if (dust) {
        const n = m.folded ?? 1;
        dustTotal += m.delta;
        dustCount += n;
        const who = m.counterparty ?? "unknown";
        const s = senders.get(who) ?? { count: 0, total: 0n };
        senders.set(who, { count: s.count + n, total: s.total + m.delta });
      }
      return { movement: movementToJson(m), balanceAfter: running.toString(), dust };
    });
    const proof: Proof = unverified
      ? {
          status: "unverified",
          text: "This token contract is not a Stellar Asset Contract and is not on the list of tokens this statement proves. Its movements are listed, but anyone can deploy a contract that reports transfers to this treasury, so they are not counted as proved.",
          computed: running.toString(),
          ...(chain ? { chain } : {}),
        }
      : proveAsset({
          treasury: input.treasury,
          asset,
          opening: open,
          computed: running,
          coverage: input.coverage,
          ...(chain ? { chain } : {}),
        });
    assets.push({
      asset,
      meta,
      opening: openingUnits.toString(),
      lines,
      totals: {
        received: received.toString(),
        sent: sent.toString(),
        fees: fees.toString(),
        beforeOpening: before.length,
      },
      dust: {
        threshold: threshold.toString(),
        count: dustCount,
        total: dustTotal.toString(),
        senders: [...senders.entries()]
          .map(([address, v]) => ({ address, count: v.count, total: v.total.toString() }))
          .sort((a, b) => b.count - a.count || (a.address < b.address ? -1 : 1)),
      },
      closing: running.toString(),
      proof,
      ...(unverified ? { unverified: true as const } : {}),
    });
  }
  const counted = assets.filter((a) => a.unverified !== true);
  const skipped = assets.length - counted.length;
  if (skipped > 0) {
    notes.push(
      `${skipped} token contract${skipped === 1 ? " is" : "s are"} listed but not proved: anyone can deploy a contract that reports transfers to this treasury, so only Stellar Asset Contracts and tokens on this pool's list are proved.`,
    );
  }
  if (open.kind === "unknown") {
    notes.push(
      "The opening balance is not known, so nothing here is proved from the beginning. State the balances at a ledger (a checkpoint) to prove what happened after it.",
    );
  }
  if (open.kind === "stated") {
    notes.push(
      `The opening balances were stated by the person who asked for this statement, at the end of ledger ${open.ledger}. Nothing before that ledger is proven; everything after it is proven against the chain.`,
    );
  }
  const bulk = assets.flatMap((a) => a.lines).filter((l) => l.movement.bulk === true);
  if (bulk.length > 0) {
    const transfers = bulk.reduce((n, l) => n + (l.movement.folded ?? 1), 0);
    notes.push(
      `${bulk.length} row${bulk.length === 1 ? "" : "s"} stand${bulk.length === 1 ? "s" : ""} for ${transfers} incoming transfers, some larger than the dust line, folded by asset, sender and day because this book was filling up. Every unit is counted; the individual transfers are on the chain.`,
    );
  }
  for (const g of input.coverage.gaps) {
    notes.push(`Not covered: ${gapText(g)}. Movements in them are unknown.`);
  }
  // An issuing account holds none of its own asset, so an issuer line proves nothing by itself: a
  // statement needs at least one asset whose balance was compared with the chain.
  const proven =
    counted.some((a) => a.proof.status === "holds") &&
    open.kind !== "unknown" &&
    counted.every((a) => a.proof.status === "holds" || a.proof.status === "issuer") &&
    !input.coverage.gaps.some((g) => overlaps(g, open.ledger + 1, input.coverage.throughLedger));
  if (proven) {
    notes.push(
      "Only assets that have moved, or that a stated opening names, are listed: a token the treasury holds that has never moved is not shown and is not part of this proof.",
    );
  }
  return {
    network: input.network,
    treasury: input.treasury,
    kind: input.kind,
    opening: open,
    coverage: input.coverage,
    builtAt: input.builtAt,
    assets,
    proven,
    notes,
  };
}

function assetOrder(a: AssetKey, b: AssetKey): number {
  const rank = (k: AssetKey): number =>
    k === "native" ? 0 : k.startsWith("contract:") ? 2 : k.startsWith("pool:") ? 3 : 1;
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

interface ProofInput {
  readonly treasury: string;
  readonly asset: AssetKey;
  readonly opening: Opening;
  readonly computed: bigint;
  readonly coverage: Coverage;
  readonly chain?: ChainBalance;
}

/** The proof for one asset. Exported so a verifier can run exactly the same rule. */
export function proveAsset(i: ProofInput): Proof {
  const computed = i.computed.toString();
  const { chain } = i;
  if (assetMeta(i.asset).issuer === i.treasury) {
    const code = assetMeta(i.asset).code;
    const amount = formatAmount(i.computed < 0n ? -i.computed : i.computed);
    return {
      status: "issuer",
      text:
        i.computed < 0n
          ? `This account issues ${code}: it holds no balance of it. The figure ${amount} is the amount it sent out net of what came back, so it is issued and still in circulation, and there is nothing to prove against a balance.`
          : i.computed > 0n
            ? `This account issues ${code}: it holds no balance of it. The figure ${amount} is the amount sent to the issuer, which burns it (removes it from circulation); how much was issued before is not part of this figure, and there is nothing to prove against a balance.`
            : `This account issues ${code}: it holds no balance of it. What it sent out and what came back to it cancel, so there is nothing to prove against a balance.`,
      computed,
    };
  }
  if (!chain) {
    return {
      status: "unchecked",
      text: "The balance was not read from the chain, so nothing here is proved.",
      computed,
    };
  }
  if (chain.error) {
    return {
      status: "unchecked",
      text: `The chain's balance could not be read (${chain.error}), so this asset is not proved. A contract that emits transfer events is not necessarily a token.`,
      computed,
      chain,
    };
  }
  const from = i.opening.ledger + 1;
  const missing = i.coverage.gaps.filter((g) => overlaps(g, from, chain.ledger));
  const diff = BigInt(chain.balance) - i.computed;
  const difference = diff.toString();
  if (i.opening.kind === "unknown") {
    // Without an opening the sum has no starting point: a difference from the chain is what came
    // before the history that was read, not an error in what was read, so it is never a mismatch.
    return {
      status: "unproven",
      text: `The books cannot be proved because the history is incomplete: the opening balance is not known. The movements read add up to ${formatAmount(i.computed)} and the chain reports ${formatAmount(BigInt(chain.balance))} at ledger ${chain.ledger}; ${diff === 0n ? "the two agree, but that proves nothing about what came before" : "the difference is what happened before the history that was read, which is not known"}. State the balances at a ledger (a checkpoint) to prove what happened after it.`,
      computed,
      chain,
      difference,
    };
  }
  const settled = chain.stableSince !== undefined && chain.stableSince <= i.coverage.throughLedger;
  if (i.coverage.throughLedger < chain.ledger && !settled) {
    return {
      status: "unproven",
      text: `The movements are known through ledger ${i.coverage.throughLedger}, but the balance was read at ledger ${chain.ledger}${chain.stableSince === undefined ? "" : ` and last changed at ledger ${chain.stableSince}`}. The books have not read that far yet.`,
      computed,
      chain,
      difference,
    };
  }
  if (i.coverage.fromLedger > from) {
    return {
      status: "unproven",
      text: `The movements start at ledger ${i.coverage.fromLedger}, after the opening at ledger ${i.opening.ledger}. Ledgers ${from} to ${i.coverage.fromLedger - 1} are not covered, so the statement cannot be proved. State a checkpoint from ledger ${i.coverage.fromLedger - 1} or later.`,
      computed,
      chain,
      difference,
    };
  }
  if (missing.length > 0) {
    return {
      status: diff === 0n ? "unproven" : "mismatch",
      text: `Not proved: ${missing.map(gapText).join("; ")} are missing from the books${diff === 0n ? ", although the numbers happen to agree" : `, and the chain's balance differs from the movements by ${difference} base units`}.`,
      computed,
      chain,
      difference,
    };
  }
  if (diff === 0n) {
    return {
      status: "holds",
      text: `The opening balance plus every movement through ledger ${chain.ledger} equals the balance the chain reported at ledger ${chain.ledger} (${chain.source})${i.coverage.throughLedger < chain.ledger ? `, which has not changed since ledger ${chain.stableSince}, so it is also the balance at ledger ${i.coverage.throughLedger} where the books end` : ""}.`,
      computed,
      chain,
      difference: "0",
    };
  }
  return {
    status: "mismatch",
    text: `The chain reports ${formatAmount(BigInt(chain.balance))} at ledger ${chain.ledger} but the movements add up to ${formatAmount(i.computed)}: ${diff > 0n ? "the chain holds more than the movements explain" : "the movements account for more than the chain holds"} (difference ${difference} base units). Some movement is missing, extra or misread.`,
    computed,
    chain,
    difference,
  };
}

export const assetTitle = (a: AssetStatement): string =>
  a.meta.issuer
    ? `${a.meta.code}:${short(a.meta.issuer)}`
    : a.meta.contract
      ? `token ${short(a.meta.contract)}`
      : a.meta.code;

export const amountText = (units: string, decimals: number): string => {
  const n = BigInt(units);
  return `${n < 0n ? "-" : ""}${formatAmount(n < 0n ? -n : n, decimals)}`;
};
