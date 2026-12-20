import { toidOf } from "./effects.js";
import {
  type AuthorityEvent,
  classicProvenance,
  type Provenance,
  type SmartVerifiers,
  signersBefore,
  smartProvenance,
} from "./provenance.js";
import { type JsonGet, NotFound } from "./read.js";
import type { Statement } from "./statement.js";

export interface ProvenanceDeps {
  readonly horizon: JsonGet;
  readonly passphrase: string;
  readonly verifiers: SmartVerifiers;
}

/** The most transactions one statement looks up for approvers; the rest are named in the notes, never dropped silently. */
export const PROVENANCE_LIMIT = 300;

/** The transactions of a statement whose approvers matter: those that moved something out, fees excluded. */
export function outgoingTransactions(st: Statement): string[] {
  const seen = new Set<string>();
  for (const a of st.assets) {
    for (const l of a.lines) {
      if (BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee") seen.add(l.movement.txHash);
    }
  }
  return [...seen];
}

interface HorizonTx {
  readonly envelope_xdr: string;
  readonly paging_token: string;
}

/**
 * Recover who approved each outgoing transaction, from the transaction itself as Horizon keeps it.
 * A transaction that cannot be fetched or read gives an "unrecognized" entry that says why; it is
 * never skipped, so a reader can see which lines have no approvers and why.
 */
export async function collectProvenance(
  deps: ProvenanceDeps,
  st: Statement,
  authority: readonly AuthorityEvent[],
  limit = PROVENANCE_LIMIT,
): Promise<{ provenance: Provenance[]; skipped: string[] }> {
  const hashes = outgoingTransactions(st);
  const take = hashes.slice(0, limit);
  const skipped = hashes.slice(limit);
  const out: Provenance[] = [];
  const one = async (hash: string): Promise<Provenance> => {
    let tx: HorizonTx;
    try {
      tx = await deps.horizon.get<HorizonTx>(`/transactions/${hash}`);
    } catch (e) {
      return {
        txHash: hash,
        kind: "unrecognized",
        approvers: [],
        ...(e instanceof NotFound ? { absent: true as const } : {}),
        notes: [
          e instanceof NotFound
            ? "Horizon does not have this transaction, so its approvers could not be read."
            : `The transaction could not be fetched (${e instanceof Error ? e.message : String(e)}).`,
        ],
      };
    }
    if (st.kind === "smart") {
      return smartProvenance(tx.envelope_xdr, deps.passphrase, hash, st.treasury, deps.verifiers);
    }
    return classicProvenance(
      tx.envelope_xdr,
      deps.passphrase,
      hash,
      signersBefore(st.treasury, authority, toidOf(tx.paging_token)),
    );
  };
  for (let i = 0; i < take.length; i += 5) {
    out.push(...(await Promise.all(take.slice(i, i + 5).map(one))));
  }
  return { provenance: out, skipped };
}
