import { defaultDustAtMost, type Statement } from "./statement.js";
import { type AssetKey, type Movement, STELLAR_DECIMALS } from "./types.js";

/**
 * Who sent a treasury dust and little else: the likely sources of address poisoning. Two entry
 * points share one rule, one over a built statement and one over raw movements.
 */

/** How much non-dust a dust sender may have sent in total, per asset, and still be flagged: this many times the dust threshold. */
export const DUST_SENDER_ALLOWANCE = 10n;

/** One address flagged as a likely poisoning source, and why. */
export interface DustSuspect {
  readonly address: string;
  /** A plain sentence for the person: what this address did in the history. */
  readonly reason: string;
}

interface Flow {
  readonly who: string | undefined;
  readonly asset: AssetKey;
  readonly delta: bigint;
  /** A tiny incoming transfer, or a row that stands for many of them. */
  readonly dust: boolean;
  /** The dust threshold of this asset in base units. */
  readonly threshold: bigint;
}

/**
 * The rule behind both dust-sender checks. A counterparty is flagged when the treasury never paid
 * it (no movement out to it), it sent at least one dust transfer, and everything else it sent
 * adds up to no more than ten times the dust threshold in each asset. Dust itself is never
 * counted against it, so a flood cannot unflag it.
 *
 * It is a heuristic and says so: a sender that wants to look innocent can send a little more than
 * ten times the threshold once (0.01 XLM and a bit) and drop out of the list. The list is a warning
 * to take seriously when it names an address, never proof that an address not on it is safe.
 */
function dustSuspectsOf(flows: readonly Flow[]): DustSuspect[] {
  const info = new Map<
    string,
    { dust: number; paid: boolean; other: Map<AssetKey, bigint>; threshold: Map<AssetKey, bigint> }
  >();
  for (const f of flows) {
    if (!f.who) continue;
    const x = info.get(f.who) ?? {
      dust: 0,
      paid: false,
      other: new Map<AssetKey, bigint>(),
      threshold: new Map<AssetKey, bigint>(),
    };
    x.threshold.set(f.asset, f.threshold);
    if (f.delta < 0n) x.paid = true;
    else if (f.dust) x.dust++;
    else x.other.set(f.asset, (x.other.get(f.asset) ?? 0n) + f.delta);
    info.set(f.who, x);
  }
  const out: DustSuspect[] = [];
  for (const [address, x] of info) {
    if (x.paid || x.dust === 0) continue;
    const small = [...x.other].every(
      ([asset, total]) => total <= DUST_SENDER_ALLOWANCE * (x.threshold.get(asset) ?? 0n),
    );
    if (!small) continue;
    const extra = [...x.other].filter(([, t]) => t > 0n).length;
    out.push({
      address,
      reason: `${x.dust} dust transfer${x.dust === 1 ? "" : "s"}${extra > 0 ? `, and other transfers that add up to no more than ${DUST_SENDER_ALLOWANCE} times the dust threshold in each asset` : ""}`,
    });
  }
  return out.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
}

/**
 * Addresses that look like address poisoning in a statement: they sent dust and little else, and
 * the treasury never sent to them (see DUST_SENDER_ALLOWANCE). A look-alike of a known address is
 * planted in the history this way to be copied by mistake. Such an address is never a safe payee.
 */
export function dustSendersOfStatement(st: Statement): DustSuspect[] {
  const flows: Flow[] = [];
  for (const a of st.assets) {
    for (const l of a.lines) {
      flows.push({
        who: l.movement.counterparty,
        asset: a.asset,
        delta: BigInt(l.movement.delta),
        dust: l.dust,
        threshold: BigInt(a.dust.threshold),
      });
    }
  }
  return dustSuspectsOf(flows);
}

export const dustOnlySenders = (st: Statement): string[] =>
  dustSendersOfStatement(st).map((d) => d.address);

/**
 * The same finding from raw movements, for callers that have no statement (a payout check), with
 * the reason for each address. Only movements of assets that can be trusted are read: a token
 * contract that is not an asset's own contract can report any transfer it likes, so `verified`
 * names the token contracts that count, and every other `contract:` asset is left out. Token
 * decimals are the ones given, seven for any other asset.
 */
export function dustSendersOfMovements(
  movements: readonly Movement[],
  opts: {
    readonly verifiedTokens?: ReadonlySet<string>;
    readonly dustAt?: (asset: AssetKey, decimals: number) => bigint;
    readonly decimals?: Readonly<Record<AssetKey, number>>;
  } = {},
): DustSuspect[] {
  const dustAt = opts.dustAt ?? defaultDustAtMost;
  const trusted = (m: Movement): boolean =>
    !m.asset.startsWith("contract:") || opts.verifiedTokens?.has(m.asset.slice(9)) === true;
  return dustSuspectsOf(
    movements.filter(trusted).map((m) => {
      const threshold = dustAt(m.asset, opts.decimals?.[m.asset] ?? STELLAR_DECIMALS);
      return {
        who: m.counterparty,
        asset: m.asset,
        delta: m.delta,
        dust:
          m.kind === "transfer" &&
          m.delta > 0n &&
          m.bulk !== true &&
          (m.folded !== undefined || m.delta <= threshold),
        threshold,
      };
    }),
  );
}
