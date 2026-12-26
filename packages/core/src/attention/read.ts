import type { SignerRef } from "../accounts/signers.js";
import type { AuthorityInput } from "../authority/map.js";
import { buildAuthorityMap } from "../authority/map.js";
import {
  type AuthorityLabels,
  readAuthorityInput,
  withAuthorityLabels,
} from "../authority/read.js";
import type { NetworkConfig } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import { readOpenProposals } from "../pool/open-proposals.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { readTreasuryState } from "../proposals/screen.js";
import type { ClassicHealth, ContractHealth } from "../rent/health.js";
import { readTreasuryHealth } from "../rent/treasury-health.js";
import { whyText } from "../text.js";
import { type Attention, attentionOf, shortSignerName } from "./attention.js";

export interface ReadAttentionOptions {
  readonly me?: string;
  readonly labelOf?: (signer: SignerRef) => string;
  readonly labels?: AuthorityLabels;
  /**
   * Reads the caller has already made or will make once for a whole page. When given, they stand
   * in for this function's own read of the same thing, so a page that shows several sections reads
   * the treasury from the chain once. The authority input comes without labels.
   */
  readonly shared?: {
    readonly authority?: () => Promise<AuthorityInput>;
    readonly health?: () => Promise<ContractHealth | ClassicHealth>;
  };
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
  // The chain's clock as the shared authority read saw it, so the orders due need no read of their own.
  let sharedClose: number | undefined;
  const [proposals, health, authority] = await Promise.all([
    tried("open proposals", async () => {
      if (!client) throw new Error("no pool was given");
      return readOpenProposals(client(), treasury);
    }),
    tried("rent", () =>
      options.shared?.health
        ? options.shared.health()
        : readTreasuryHealth(readers, network, treasury),
    ),
    tried("single points of failure", async () => {
      const labels = { smart: shortSignerName, ...options.labels };
      if (options.shared?.authority) {
        const input = await options.shared.authority();
        if (input.kind === "smart" && input.state.closeTime !== undefined)
          sharedClose = input.state.closeTime;
        return buildAuthorityMap(withAuthorityLabels(input, labels));
      }
      return buildAuthorityMap(
        await readAuthorityInput(readers, network, treasury, classic, labels),
      );
    }),
  ]);
  const closeTime = authority?.routes.some((r) => r.order)
    ? (sharedClose ??
      (await tried("standing orders due", async () =>
        Number(
          (
            await (readers.rpc as NonNullable<typeof readers.rpc>).getLatestLedger()
          ).closeTime,
        ),
      )))
    : undefined;
  const first = proposals?.proposals[0];
  // The state of a smart treasury is what the authority read already holds; only a classic
  // account, or a smart one whose authority could not be read, is read again here.
  const known =
    first && options.shared?.authority
      ? await tried("treasury state", options.shared.authority)
      : undefined;
  const read =
    first && known?.kind === "smart"
      ? { state: known.state }
      : first
        ? await readTreasuryState(
            readers,
            network,
            { kind: treasury.startsWith("G") ? "classic" : "smart", treasury },
            [],
          )
        : undefined;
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
