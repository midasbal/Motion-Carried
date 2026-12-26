import { exportBundle, type ProposalBundle } from "../pool/bundle.js";
import type { PoolClient } from "../pool/client.js";
import { readTransaction } from "../pool/transaction-lookup.js";
import type { ChainReaders } from "../proposals/inflight.js";
import type { ProposalLink, Statement } from "./statement.js";

/** How many transactions are looked up at once in the pool. */
const AT_ONCE = 5;

/** The hash of the transaction inside a fee-bump, as Horizon reports it; undefined for an ordinary transaction or when it cannot be read. */
async function innerHashOf(readers: ChainReaders, hash: string): Promise<string | undefined> {
  try {
    return readers.horizon ? (await readTransaction(readers.horizon, hash)).innerHash : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which proposals in the pool were executed by each outgoing transaction of a statement, by hash;
 * the pool is never believed about the chain. `lookedUp` is false when the pool was not asked or
 * could not answer: nothing is then claimed about proposals, because nobody looked.
 */
export async function linkProposals(
  client: PoolClient,
  readers: ChainReaders,
  st: Statement,
  wanted: boolean,
): Promise<{ links: Map<string, ProposalLink>; lookedUp: boolean }> {
  const links = new Map<string, ProposalLink>();
  if (!wanted) return { links, lookedUp: false };
  const hashes = new Set<string>();
  for (const a of st.assets) {
    for (const l of a.lines) {
      if (BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee") hashes.add(l.movement.txHash);
    }
  }
  const list = [...hashes];
  try {
    for (let i = 0; i < list.length; i += AT_ONCE) {
      await Promise.all(
        list.slice(i, i + AT_ONCE).map(async (hash) => {
          const mine = (p: { treasury: string; network: string }) =>
            p.treasury === st.treasury && p.network === st.network;
          let hit = (await client.byTransaction(hash)).items.find(mine);
          if (!hit && st.kind === "classic") {
            // A classic payout sent inside a fee-bump shows on the chain under the wrapper's hash; the proposal
            // is known by the hash of the transaction the signers approved, which Horizon names as the inner one.
            const inner = await innerHashOf(readers, hash);
            if (inner) hit = (await client.byTransaction(inner)).items.find(mine);
          }
          if (hit) {
            links.set(hash, {
              id: hit.id,
              ...(hit.number === undefined ? {} : { number: hit.number }),
            });
          }
        }),
      );
    }
  } catch {
    return { links: new Map(), lookedUp: false };
  }
  return { links, lookedUp: true };
}

/** The signed bundles of the proposals the statement links to, for the audit pack. */
export async function bundlesOf(
  client: PoolClient,
  links: ReadonlyMap<string, ProposalLink>,
  now: number,
  /** Called after each proposal is fetched, so a caller with a time limit can see the read is moving. */
  progress?: () => void,
): Promise<ProposalBundle[]> {
  const ids = [...new Set([...links.values()].map((l) => l.id))];
  const out: ProposalBundle[] = [];
  for (const id of ids) {
    const view = await client.fetch(id);
    out.push(JSON.parse(exportBundle(view, now)) as ProposalBundle);
    progress?.();
  }
  return out;
}
