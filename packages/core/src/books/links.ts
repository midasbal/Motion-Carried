import { describeProposal } from "../accounts/decode.js";
import { type RuleView, ruleLabel } from "../accounts/rules.js";
import { ordersOf } from "../orders/describe.js";
import { STANDING_ORDER_WASM_HASH } from "../orders/pin.js";
import { exportBundle, type ProposalBundle } from "../pool/bundle.js";
import type { PoolClient } from "../pool/client.js";
import { readTransaction } from "../pool/transaction-lookup.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { isSmartChunk } from "../proposals/model.js";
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

/** The most governance proposals that are opened to find which one created a standing order. */
const ORDER_SEARCH_LIMIT = 40;

/**
 * For each standing order the treasury has now, the sentence a payment sent under it is shown with:
 * the rule's number and name and, when the pool has it, the executed proposal whose call added that
 * rule (found by the rule's name and the order's terms). Nothing here is stored or signed: it is
 * worked out when the statement is shown, so the audit pack's format does not change. A payment
 * sent under an order needs no approval, which is why it has no proposal of its own.
 */
export async function orderNotes(
  client: PoolClient | undefined,
  treasury: string,
  rules: readonly RuleView[],
): Promise<Map<number, string>> {
  const orders = rules.filter((r) => r.policies.some((p) => p.kind === "standing-order"));
  const out = new Map<number, string>();
  if (orders.length === 0) return out;
  const made = new Map<number, ProposalLink>();
  // The policy contracts the orders run on are known by their pinned build, which is how a decode recognises one.
  const wasmHashes: Record<string, string> = {};
  for (const r of orders) {
    for (const p of r.policies)
      if (p.kind === "standing-order") wasmHashes[p.address] = STANDING_ORDER_WASM_HASH;
  }
  if (client) {
    try {
      const list = await client.listAll(treasury, { status: ["executed"] });
      const governance = list.items.filter((i) => i.purpose === "governance");
      for (const item of governance.slice(0, ORDER_SEARCH_LIMIT)) {
        const view = await client.fetch(item.id);
        for (const chunk of view.proposal.chunks) {
          if (!isSmartChunk(chunk.signable)) continue;
          for (const e of describeProposal(chunk.signable, undefined, { wasmHashes }).effects) {
            if (e.kind !== "add-rule") continue;
            const added = ordersOf([e.rule])[0]?.order;
            if (!added) continue;
            for (const r of orders) {
              const now = ordersOf([r])[0]?.order;
              if (
                now &&
                !made.has(r.id) &&
                e.rule.name === r.name &&
                added.token === now.token &&
                added.payee === now.payee &&
                added.amount === now.amount &&
                added.payments === now.payments
              ) {
                made.set(r.id, {
                  id: item.id,
                  ...(view.number === undefined ? {} : { number: view.number }),
                });
              }
            }
          }
        }
      }
    } catch {
      // The pool could not say which proposal made an order: the order is still named.
    }
  }
  for (const r of orders) {
    const by = made.get(r.id);
    out.set(
      r.id,
      `sent under the standing order ${ruleLabel(r)}, which needs no approval${
        by
          ? `; the order was made by proposal ${by.number === undefined ? by.id.slice(0, 12) : `#${by.number}`}`
          : ""
      }`,
    );
  }
  return out;
}
