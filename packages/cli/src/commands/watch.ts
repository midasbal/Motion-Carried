import { EVENTS_PAGE_MAX, type PoolEvent, plain } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { privateReadsHint } from "../private-hint.js";
import type { Command } from "./command.js";
import { explorerTx } from "./rent-shared.js";

const approvalsText = (e: PoolEvent): string => {
  const a = e.approvals;
  if (!a) return "";
  return a.need === null ? `${a.have} approvals` : `${a.have} of ${a.need} approvals`;
};

/**
 * One line about an event, from its numbers only (an event never carries a payee, amount or
 * label). The pool wrote the event, so every field is filtered before it is printed.
 */
export const describeEvent = (e: PoolEvent): string => plain(describeRaw(e));

function describeRaw(e: PoolEvent): string {
  const p = `Proposal ${e.short}`;
  const word = e.purpose === "payout" ? "payments" : "steps";
  const parts = e.chunks ? `${e.chunks.done} of ${e.chunks.total} ${word}` : "";
  switch (e.type) {
    case "proposal.created":
      return `${p} created`;
    case "approval.added":
      return `${p}: ${approvalsText(e)}`;
    case "approval.withdrawn":
      return `${p}: an approval was withdrawn${e.approvals ? ` (${approvalsText(e)} left)` : ""}`;
    case "proposal.ready":
      return `${p} is ready to run`;
    case "chunk.executed":
      return `${p}: ${parts} executed`;
    case "proposal.executed":
      return `${p} executed`;
    case "chunk.consumed":
      return `${p}: ${word === "payments" ? "a payment" : "a step"} was used on chain, transaction unknown`;
    case "proposal.stopped":
      return `${p} stopped after ${parts} (${e.reason ?? "unknown reason"})`;
    case "proposal.expired":
      return `${p} expired`;
    case "proposal.invalidated":
      return `${p} can no longer run (${e.reason ?? "unknown reason"})`;
    case "proposal.cancelled":
      return `${p} cancelled`;
    case "webhook.changed":
      return `A webhook was ${e.webhook?.action ?? "changed"} (${e.webhook?.active ?? 0} active)`;
    case "access.changed":
      return accessText(e);
  }
}

/** Who changed read access and how; a token is named by id and kind, never by value. */
function accessText(e: PoolEvent): string {
  const a = e.access;
  if (!a) return "Read access changed";
  const tokens = `${a.active} ${a.active === 1 ? "token" : "tokens"} active`;
  const token = a.token ? `${a.token.kind} token ${a.token.id}` : "a token";
  switch (a.action) {
    case "on":
      return `Private reads turned on by ${a.by}`;
    case "off":
      return `Private reads turned off by ${a.by}`;
    case "issue":
      return `${token} issued by ${a.by} (${tokens})`;
    case "revoke":
      return `${token} revoked by ${a.by} (${tokens})`;
  }
}

const iso = (seconds: number): string =>
  new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

export const watch: Command = {
  name: "watch",
  summary: "Poll a treasury's event log and print each new event",
  usage: "carried watch <treasury-address> [--once] [--interval SECONDS]",
  description:
    "Polls the pool's event log (the JSON events route, not the Atom feed) every --interval seconds and prints the events after the last one it printed, oldest first, so none is missed however many arrive between two polls; an event shows up within one interval of being written, not the moment it happens. Events carry short ids, counts and transaction links, never payees, amounts or labels. Without --once it runs until you stop it. The pool's Atom feed is for a feed reader; this command does not read it.",
  positionals: [{ name: "treasury", help: "the treasury address (C or G)" }],
  options: {
    once: { type: "boolean", help: "print the current events and exit" },
    interval: {
      type: "number",
      value: "SECONDS",
      help: "seconds between polls (default 15, at least 5)",
    },
    count: {
      type: "number",
      value: "N",
      help: "how many of the most recent events to print first (default 20)",
    },
  },
  examples: ["carried watch CABC... --once", "carried watch GABC... --pool http://127.0.0.1:8787"],
  async run(args, ctx) {
    const treasury = args.positionals[0];
    if (
      !treasury ||
      !(StrKey.isValidContract(treasury) || StrKey.isValidEd25519PublicKey(treasury))
    ) {
      throw new UsageError("Give the treasury address (a C or G address).");
    }
    const interval = Math.max(5, (args.options.interval as number | undefined) ?? 15) * 1000;
    const first = Math.min(
      EVENTS_PAGE_MAX,
      Math.max(1, (args.options.count as number | undefined) ?? 20),
    );
    const client = ctx.client(false);
    const show = (e: PoolEvent): void => {
      const link = e.tx ? plain(explorerTx(ctx.network.name, e.tx)) : undefined;
      const line = {
        id: e.id,
        seq: e.seq,
        updated: iso(e.at),
        type: e.type,
        title: ctx.json ? describeRaw(e) : describeEvent(e),
      };
      ctx.io.out(
        ctx.json
          ? `${JSON.stringify({ ...line, ...(link ? { link } : {}) })}\n`
          : `${line.updated}  ${plain(e.type).padEnd(20)} ${line.title}${link ? `  ${link}` : ""}\n`,
      );
    };
    // The cursor is the highest seq printed. Each poll asks for what came after it, a page at a time.
    let cursor: number | undefined;
    const stop = new AbortController();
    const onSignal = (): void => stop.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      for (;;) {
        if (cursor === undefined) {
          const recent = (await client.events(treasury, { limit: first })).items;
          cursor = recent.reduce((m, e) => Math.max(m, e.seq), 0);
          for (const e of [...recent].reverse()) show(e);
          if (recent.length === 0) {
            if (!ctx.json) ctx.io.err("No events yet for this treasury.\n");
            privateReadsHint(ctx, treasury);
          }
        } else {
          for (;;) {
            const page = (await client.events(treasury, { after: cursor, limit: EVENTS_PAGE_MAX }))
              .items;
            for (const e of page) {
              show(e);
              cursor = Math.max(cursor, e.seq);
            }
            if (page.length < EVENTS_PAGE_MAX) break;
          }
        }
        if (args.options.once === true) return 0;
        await new Promise<void>((res) => {
          const t = setTimeout(res, interval);
          stop.signal.addEventListener("abort", () => {
            clearTimeout(t);
            res();
          });
        });
        if (stop.signal.aborted) return 0;
      }
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  },
};
