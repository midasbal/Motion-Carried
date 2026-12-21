import type { PoolEvent } from "@motion-carried/core";
import { short } from "@motion-carried/core";
import { headline, linkFor, sentence, withoutControls } from "./messages.js";

const xmlText = (s: string): string =>
  withoutControls(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const iso = (seconds: number): string =>
  new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * An Atom 1.0 feed (RFC 4287) of a treasury's recent events, newest first. Numbers only: titles and
 * text come from `headline` and `sentence`, which never contain a label, payee or amount. Entry ids
 * are derived from the event, so a reader never sees the same event twice or a changed one.
 */
export function atomFeed(
  network: string,
  treasury: string,
  events: readonly PoolEvent[],
  opts: { readonly linkTemplate: string; readonly selfUrl?: string },
): string {
  const updated = events[0] ? iso(events[0].at) : "1970-01-01T00:00:00Z";
  const lines: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>urn:motion-carried:feed:${xmlText(network)}:${xmlText(treasury)}</id>`,
    `  <title>Motion Carried: ${xmlText(network)} treasury ${xmlText(short(treasury))}</title>`,
    `  <updated>${updated}</updated>`,
    "  <author><name>Motion Carried pool</name></author>",
  ];
  if (opts.selfUrl)
    lines.push(`  <link rel="self" type="application/atom+xml" href="${xmlText(opts.selfUrl)}"/>`);
  for (const e of events) {
    const link = linkFor(e, opts.linkTemplate);
    lines.push(
      "  <entry>",
      `    <id>urn:motion-carried:event:${e.id}</id>`,
      `    <title>${xmlText(headline(e))}</title>`,
      `    <updated>${iso(e.at)}</updated>`,
      `    <category term="${xmlText(e.type)}"/>`,
      ...(link ? [`    <link rel="alternate" href="${xmlText(link)}"/>`] : []),
      `    <content type="text">${xmlText(sentence(e))}</content>`,
      "  </entry>",
    );
  }
  lines.push("</feed>", "");
  return lines.join("\n");
}
