import type { Proposal } from "../proposals/model.js";
import type { PoolClient } from "./client.js";

/** The open proposals of a treasury, as the impact preview and the treasury page need them. */
export interface OpenProposals {
  readonly proposals: Proposal[];
  /** The treasury has more open proposals than are read (the first ones are). */
  readonly cut: boolean;
}

/** How many proposals are fetched at once: enough to be quick, few enough not to flood a pool. */
const AT_ONCE = 8;

/**
 * Every open proposal of the treasury through the pool's cursors, each one fetched and verified by
 * the client, a few at a time. Throws when the pool cannot be read: the caller decides whether that
 * stops the page or the command or only says "not checked".
 */
export async function readOpenProposals(
  client: PoolClient,
  treasury: string,
  kind?: Proposal["kind"],
  /** Called after each batch of proposals is read, so a caller with a time limit can see the read is moving. */
  progress?: () => void,
): Promise<OpenProposals> {
  const list = await client.listAll(treasury, { status: "open" });
  progress?.();
  const proposals: Proposal[] = [];
  for (let i = 0; i < list.items.length; i += AT_ONCE) {
    const fetched = await Promise.all(
      list.items.slice(i, i + AT_ONCE).map(async (item) => (await client.fetch(item.id)).proposal),
    );
    proposals.push(...fetched.filter((p) => kind === undefined || p.kind === kind));
    progress?.();
  }
  return { proposals, cut: list.truncated };
}

/** The open proposals of a treasury as the impact preview takes them: the list, or why it could not be read. */
export interface OpenProposalsOrWhy {
  readonly proposals?: Proposal[];
  readonly unavailable?: string;
  readonly cut?: boolean;
}

/** Every open proposal of the treasury read and verified from the pool; says why when it cannot. */
export async function openProposalsOrWhy(
  client: PoolClient,
  treasury: string,
): Promise<OpenProposalsOrWhy> {
  try {
    const open = await readOpenProposals(client, treasury);
    return { proposals: open.proposals, cut: open.cut };
  } catch (e) {
    return { unavailable: (e instanceof Error ? e.message : String(e)).split("\n")[0] as string };
  }
}
