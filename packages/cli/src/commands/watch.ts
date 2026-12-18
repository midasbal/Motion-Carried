import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import type { Command } from "./command.js";

export interface FeedEntry {
  readonly id: string;
  readonly updated: string;
  readonly type: string;
  readonly title: string;
  readonly link?: string;
}

const unxml = (s: string): string =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** Entries of the pool's own Atom feed (a fixed, simple shape), newest first as served. */
export function parseFeed(xml: string): FeedEntry[] {
  const out: FeedEntry[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const body = m[1] ?? "";
    const get = (re: RegExp): string | undefined => {
      const hit = re.exec(body);
      return hit?.[1] === undefined ? undefined : unxml(hit[1]);
    };
    const id = get(/<id>([^<]*)<\/id>/);
    const updated = get(/<updated>([^<]*)<\/updated>/);
    const type = get(/<category term="([^"]*)"/);
    const title = get(/<title>([^<]*)<\/title>/);
    const link = get(/<link rel="alternate" href="([^"]*)"/);
    if (id && updated && type && title)
      out.push({ id, updated, type, title, ...(link ? { link } : {}) });
  }
  return out;
}

export const watch: Command = {
  name: "watch",
  summary: "Follow a treasury's Atom feed and print each event as it happens",
  usage: "carried watch <treasury-address> [--once] [--interval SECONDS]",
  description:
    "Polls the pool's feed with conditional requests (an unchanged feed costs no body) and prints new events, oldest first. Events carry short ids, counts and transaction links, never payees, amounts or labels. Without --once it runs until you stop it.",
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
      help: "with --once: how many recent events to print (default 20)",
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
    const limit = (args.options.count as number | undefined) ?? 20;
    const client = ctx.client(false);
    const seen = new Set<string>();
    let etag: string | undefined;
    let first = true;
    const stop = new AbortController();
    const onSignal = (): void => stop.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      for (;;) {
        const r = await client.feed(treasury, etag);
        if (r.status === 200 && r.text !== undefined) {
          etag = r.etag;
          const entries = parseFeed(r.text);
          const fresh = entries.filter((e) => !seen.has(e.id));
          for (const e of entries) seen.add(e.id);
          const shown = (first ? fresh.slice(0, limit) : fresh).reverse();
          for (const e of shown) {
            ctx.io.out(
              ctx.json
                ? `${JSON.stringify(e)}\n`
                : `${e.updated}  ${e.type.padEnd(20)} ${e.title}${e.link ? `  ${e.link}` : ""}\n`,
            );
          }
          if (first && shown.length === 0 && !ctx.json)
            ctx.io.err("No events yet for this treasury.\n");
        }
        first = false;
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
