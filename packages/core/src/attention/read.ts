import type { SignerRef } from "../accounts/signers.js";
import { buildAuthorityMap } from "../authority/map.js";
import { type AuthorityLabels, readAuthorityInput } from "../authority/read.js";
import type { NetworkConfig } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import { readOpenProposals } from "../pool/open-proposals.js";
import type { ChainReaders } from "../proposals/inflight.js";
import type { Proposal } from "../proposals/model.js";
import { readTreasuryState } from "../proposals/screen.js";
import { readTreasuryHealth } from "../rent/treasury-health.js";
import { whyText } from "../text.js";
import { type Attention, attentionOf, shortSignerName } from "./attention.js";

export interface ReadAttentionOptions {
  readonly me?: string;
  readonly labelOf?: (signer: SignerRef) => string;
  readonly labels?: AuthorityLabels;
}

/**
 * The reads behind the attention list, the same ones `carried health`, `carried authority` and the
 * open proposals use. Each read that fails is named and the others still answer.
 */
export async function readAttention(
  readers: ChainReaders,
  network: NetworkConfig,
  client: (() => PoolClient) | undefined,
  treasury: string,
  options: ReadAttentionOptions = {},
): Promise<Attention> {
  const notChecked: string[] = [];
  const tried = async <T>(what: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (e) {
      notChecked.push(`${what}: ${whyText(e)}`);
      return undefined;
    }
  };
  const classic = treasury.startsWith("G");
  const [proposals, health, authority] = await Promise.all([
    tried("open proposals", async () => {
      if (!client) throw new Error("no pool was given");
      return readOpenProposals(client(), treasury);
    }),
    tried("rent", () => readTreasuryHealth(readers, network, treasury)),
    tried("single points of failure", async () =>
      buildAuthorityMap(
        await readAuthorityInput(readers, network, treasury, classic, {
          smart: shortSignerName,
          ...options.labels,
        }),
      ),
    ),
  ]);
  const closeTime = authority?.routes.some((r) => r.order)
    ? await tried("standing orders due", async () =>
        Number(
          (await (readers.rpc as NonNullable<typeof readers.rpc>).getLatestLedger()).closeTime,
        ),
      )
    : undefined;
  const first = proposals?.proposals[0];
  const read = first ? await readTreasuryState(readers, network, treasuryRef(treasury)) : undefined;
  if (read?.failure !== undefined) notChecked.push(`treasury state: ${read.failure}`);
  return attentionOf({
    treasury,
    ...(proposals ? { proposals } : {}),
    ...(read?.state ? { state: read.state } : {}),
    ...(health ? { health } : {}),
    ...(authority ? { authority } : {}),
    ...(closeTime === undefined ? {} : { closeTime }),
    ...(options.me !== undefined ? { me: options.me } : {}),
    ...(options.labelOf ? { labelOf: options.labelOf } : {}),
    notChecked,
  });
}

/** What `readTreasuryState` reads a treasury through when no one proposal is the subject: its kind, its address and no chunks. */
export function treasuryRef(treasury: string): Proposal {
  return {
    kind: treasury.startsWith("G") ? "classic" : "smart",
    treasury,
    chunks: [],
  } as unknown as Proposal;
}
