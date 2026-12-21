import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { verifyWebhookSignature } from "@motion-carried/core";

/**
 * A small receiver for the pool's signed (json format) webhooks. It verifies the signature over the
 * exact body with the secret shown at registration, refuses an old timestamp, takes each event once
 * and then prints it, posts it on to a JSON endpoint of yours, or posts one short line to a chat
 * channel's incoming webhook. It answers 200 only when that worked, so the pool tries again.
 */

export type Forward =
  | { readonly kind: "print"; readonly print: (line: string) => void }
  | {
      readonly kind: "json" | "chat";
      readonly url: string;
      readonly send?: typeof fetch;
    };

export interface Receiver {
  readonly secret: string;
  readonly forward: Forward;
  /** Ids of the events already handled. */
  readonly seen: Set<string>;
  readonly now?: () => number;
}

export interface Answer {
  readonly status: number;
  readonly text: string;
}

const REMEMBERED = 10_000;
export const MAX_BODY = 64 * 1024;

/** Only characters that cannot make a mention, a link or markup in a chat. */
const quiet = (value: unknown): string =>
  String(value ?? "")
    .replace(/[^A-Za-z0-9 ._:,()/-]/g, "")
    .slice(0, 120);

export function chatLine(event: Record<string, unknown>): string {
  const approvals = event.approvals as { have?: unknown; need?: unknown } | undefined;
  const chunks = event.chunks as { done?: unknown; total?: unknown } | undefined;
  return [
    `Motion Carried (${quiet(event.network)}): ${quiet(event.type)}`,
    event.short ? `proposal ${quiet(event.short)}` : "",
    approvals ? `approvals ${quiet(approvals.have)} of ${quiet(approvals.need ?? "?")}` : "",
    chunks ? `chunks ${quiet(chunks.done)} of ${quiet(chunks.total)}` : "",
    event.tx ? `transaction ${quiet(event.tx)}` : "",
    `treasury ${quiet(event.treasury)}`,
  ]
    .filter((x) => x !== "")
    .join(", ");
}

const post = async (send: typeof fetch, url: string, body: string): Promise<string | undefined> => {
  try {
    const res = await send(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    return res.ok ? undefined : `the other end answered ${res.status}`;
  } catch {
    // The address is a secret, so the error, which may name it, is not repeated.
    return "the other end could not be reached";
  }
};

export async function receive(
  r: Receiver,
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  body: string,
): Promise<Answer> {
  const checked = verifyWebhookSignature({
    secret: r.secret,
    body,
    headers,
    ...(r.now ? { now: r.now() } : {}),
  });
  if (!checked.ok) return { status: 401, text: checked.reason };
  let event: Record<string, unknown>;
  try {
    event = (JSON.parse(body) as { event: Record<string, unknown> }).event;
    if (typeof event.id !== "string") throw new Error("no id");
  } catch {
    return { status: 400, text: "The body is not a pool event." };
  }
  const id = event.id as string;
  if (r.seen.has(id)) return { status: 200, text: "Already handled." };
  if (r.forward.kind === "print") r.forward.print(body);
  else {
    const { url, send = fetch, kind } = r.forward;
    const line = chatLine(event);
    const chat = /(^|\.)discord(app)?\.com$/.test(new URL(url).hostname)
      ? { content: line, allowed_mentions: { parse: [] } }
      : { text: line };
    const failed = await post(send, url, kind === "json" ? body : JSON.stringify(chat));
    if (failed) return { status: 502, text: failed };
  }
  r.seen.add(id);
  if (r.seen.size > REMEMBERED) r.seen.delete(r.seen.values().next().value as string);
  return { status: 200, text: "Handled." };
}

export function serve(r: Receiver) {
  return createServer((req, res) => {
    const answer = (a: Answer): void => {
      res.writeHead(a.status, { "content-type": "text/plain" });
      res.end(a.text);
    };
    if (req.method !== "POST") return answer({ status: 405, text: "POST only." });
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (part: Buffer) => {
      size += part.length;
      if (size > MAX_BODY) req.destroy();
      else parts.push(part);
    });
    req.on("end", () => {
      void receive(r, req.headers, Buffer.concat(parts).toString("utf8")).then(answer, () =>
        answer({ status: 500, text: "Failed." }),
      );
    });
  });
}

const secretIn = (path: string): string => readFileSync(path, "utf8").trim();

function main(): void {
  const { values } = parseArgs({
    options: {
      "secret-file": { type: "string" },
      port: { type: "string", default: "8790" },
      "forward-url-file": { type: "string" },
      as: { type: "string", default: "json" },
    },
  });
  const usage =
    "Usage: npm run webhook:receive -- --secret-file FILE [--port N] [--forward-url-file FILE --as json|chat]";
  if (!values["secret-file"] || (values.as !== "json" && values.as !== "chat")) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const forward: Forward = values["forward-url-file"]
    ? { kind: values.as, url: secretIn(values["forward-url-file"]) }
    : { kind: "print", print: (line) => console.log(line) };
  const port = Number(values.port);
  serve({ secret: secretIn(values["secret-file"]), forward, seen: new Set() }).listen(
    port,
    "127.0.0.1",
    () => console.error(`Listening on http://127.0.0.1:${port}`),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
