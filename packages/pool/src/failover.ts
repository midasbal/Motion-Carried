import { createRpc, isTransient, type NetworkConfig, RpcDidNotAnswer } from "@motion-carried/core";
import { hostOf, sameNode } from "@motion-carried/indexer";

/**
 * Reads on the pool's Soroban RPC with one more try on the second node the pool already has
 * configured (the one its books compare against), when the first stalls or cannot be reached.
 *
 * Three rules keep this safe:
 * - A read sequence is asked whole. If its first call was answered by one node and a later call
 *   stalled, the whole sequence is asked again on the other node: a ledger from one node and the
 *   entries at that ledger from another would be a mixed reading.
 * - Nothing is sent through here. The server a sequence receives refuses `sendTransaction` on
 *   either node, so a transaction that may have landed is never offered to a second node.
 * - A second node that is the first node under another spelling is not a second node: there is
 *   then nothing to fall back to, and nothing is said as if there were.
 */

type Server = ReturnType<typeof createRpc>;

/** What a node that did not answer looks like: a read that outran its time, a refused or lost connection, a node that is down. Not a contract's own refusal. */
export function nodeDidNotAnswer(e: unknown): boolean {
  if (e instanceof RpcDidNotAnswer) return true;
  if (isTransient(e)) return true;
  const code = (e as { code?: unknown } | null)?.code;
  const cause = (e as { cause?: unknown } | null)?.cause;
  return (
    (typeof code === "string" &&
      ["ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"].includes(code)) ||
    (cause !== undefined && cause !== e && nodeDidNotAnswer(cause))
  );
}

/** One time the first node did not answer and what came of it. */
export interface FallbackNote {
  readonly at: number;
  readonly text: string;
}

export interface Failover {
  /** Ask one whole read sequence of the first node, and once of the second when the first did not answer. */
  run<T>(read: (server: Server) => Promise<T>): Promise<T>;
  /** Sentences for an operator about recent fallbacks, newest last. Empty when the first node has answered everything. */
  notes(now: number): string[];
  /** The hosts, for a sentence. */
  readonly hosts: { readonly first: string; readonly second: string | undefined };
}

/** How long a fallback stays in the notes, in seconds. */
export const FALLBACK_NOTE_SECONDS = 3600;

const NO_SENDING =
  "A transaction is never sent through the second-node path: a send that may have landed is not offered to another node.";

/** A server that reads and simulates but refuses every way of sending. */
function readOnly(server: Server): Server {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^_?send/i.test(prop)) {
        return () => {
          throw new Error(NO_SENDING);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

export function failover(opts: {
  readonly first: Server;
  readonly firstUrl: string;
  readonly second?: Server;
  readonly secondUrl?: string;
  readonly now?: () => number;
}): Failover {
  const clock = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const distinct =
    opts.second !== undefined &&
    opts.secondUrl !== undefined &&
    !sameNode(opts.firstUrl, opts.secondUrl);
  const first = hostOf(opts.firstUrl);
  const second = distinct && opts.secondUrl ? hostOf(opts.secondUrl) : undefined;
  const log: FallbackNote[] = [];
  const note = (text: string): void => {
    log.push({ at: clock(), text });
    if (log.length > 5) log.shift();
  };
  return {
    hosts: { first, second },
    async run(read) {
      try {
        return await read(readOnly(opts.first));
      } catch (e) {
        if (!distinct || !opts.second || !nodeDidNotAnswer(e)) throw e;
        const why = e instanceof Error ? e.message : String(e);
        try {
          const value = await read(readOnly(opts.second));
          note(
            `The first Soroban RPC (${first}) did not answer a read and the second (${second}) did: the read was made again whole on the second node. What the first said: ${why}`,
          );
          return value;
        } catch (e2) {
          if (!nodeDidNotAnswer(e2)) throw e2;
          const why2 = e2 instanceof Error ? e2.message : String(e2);
          note(
            `Neither Soroban RPC answered a read: the first (${first}) and the second (${second}) both failed.`,
          );
          throw new Error(
            `Neither Soroban RPC answered. The first (${first}): ${why} The second (${second}): ${why2}`,
            { cause: e },
          );
        }
      }
    },
    notes(now) {
      return log.filter((n) => now - n.at < FALLBACK_NOTE_SECONDS).map((n) => n.text);
    },
  };
}

/** The pool's pair of nodes for a network: its own RPC and, when one is configured and differs, a second. */
export function failoverFor(network: NetworkConfig, secondUrl: string | undefined): Failover {
  const firstUrl = network.rpcUrl ?? "";
  const first = createRpc(network);
  if (!secondUrl || sameNode(firstUrl, secondUrl)) {
    return failover({ first, firstUrl });
  }
  return failover({
    first,
    firstUrl,
    second: createRpc({ ...network, rpcUrl: secondUrl }),
    secondUrl,
  });
}
