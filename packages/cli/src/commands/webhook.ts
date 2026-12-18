import { readFileSync } from "node:fs";
import {
  EVENT_TYPES,
  type EventType,
  signMessage,
  WEBHOOK_FORMATS,
  type WebhookFormat,
  webhookMessage,
  webhookUrlDigest,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

const treasuryArg = (v: string | undefined): string => {
  if (!v || !(StrKey.isValidContract(v) || StrKey.isValidEd25519PublicKey(v))) {
    throw new UsageError("Give the treasury address (a C or G address).");
  }
  return v;
};

export const webhookAdd: Command = {
  name: "webhook add",
  summary: "Register a webhook (Discord, Slack or signed JSON) for a treasury's events",
  usage: "carried webhook add <treasury> --format discord|slack|json --key NAME [--url-file FILE]",
  description:
    "A current signer of the treasury registers a URL that the pool will post events to: a proposal needs approval, is ready, ran. The URL is a bearer secret (whoever has it can post into your channel), so it is never taken from the command line: it is asked without echo, or read from --url-file. The signature covers the treasury, a digest of the URL and the time. The pool never shows the URL again, only its host and a random tag. A json webhook is signed: the secret is printed once, here, and a receiver can check each delivery with verifyWebhookSignature from @motion-carried/core.",
  positionals: [{ name: "treasury", help: "the treasury address" }],
  options: {
    format: { type: "string", value: "discord|slack|json", help: "the body format (required)" },
    events: {
      type: "string",
      value: "a,b",
      help: `only these events (default all): ${EVENT_TYPES.join(", ")}`,
    },
    labels: {
      type: "boolean",
      help: "include the proposal label in messages (default: numbers only)",
    },
    "url-file": {
      type: "string",
      value: "FILE",
      help: "read the URL from this file instead of asking",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: ["carried webhook add CABC... --format discord --key alice"],
  async run(args, ctx) {
    const treasury = treasuryArg(args.positionals[0]);
    const format = args.options.format as string | undefined;
    if (!format || !(WEBHOOK_FORMATS as readonly string[]).includes(format)) {
      throw new UsageError(`--format is one of ${WEBHOOK_FORMATS.join(", ")}.`);
    }
    const events = args.options.events
      ? (args.options.events as string).split(",").map((e) => e.trim())
      : undefined;
    for (const e of events ?? []) {
      if (!(EVENT_TYPES as readonly string[]).includes(e))
        throw new UsageError(`"${e}" is not an event. Events: ${EVENT_TYPES.join(", ")}.`);
    }
    // The URL first, then the key: with --key-stdin the URL cannot also come from stdin, so it is a file or a prompt.
    let url: string;
    const file = args.options["url-file"] as string | undefined;
    if (file) url = readFileSync(file, "utf8").trim();
    else if (ctx.io.terminal)
      url = (await ctx.io.terminal.ask("Webhook URL (not shown): ", { hidden: true })).trim();
    else throw new UsageError("There is no terminal to ask the URL on. Give --url-file FILE.");
    let host: string;
    try {
      host = new URL(url).host;
    } catch {
      throw new UsageError("That is not a URL.");
    }
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    const at = ctx.now();
    const digest = webhookUrlDigest(url);
    ctx.io.err(
      `Register a ${format} webhook on ${host} (URL digest ${digest.slice(0, 10)}) for treasury ${treasury}\n  events: ${events?.join(", ") ?? "all"}   labels: ${args.options.labels ? "yes" : "no (numbers only)"}   signed by ${signer.keypair.publicKey()}\n`,
    );
    await confirmAction(
      {
        verb: "register",
        token: digest.slice(0, 10),
        governance: false,
        question: "Register this webhook?",
      },
      args.options,
      ctx.io,
    );
    const proof = signMessage(
      webhookMessage("register", { network: ctx.network.name, treasury, target: digest, at }),
      signer.keypair,
    );
    const res = await ctx.client(false).registerWebhook(treasury, {
      url,
      format: format as WebhookFormat,
      ...(events ? { events: events as EventType[] } : {}),
      ...(args.options.labels ? { includeLabels: true } : {}),
      at,
      proof,
    });
    const w = res.webhook;
    emit(
      ctx,
      `Registered webhook ${w.id}: ${w.fingerprint}, ${w.format}, ${w.status}.${res.secret ? `\nSigning secret (shown once, keep it): ${res.secret}` : ""}`,
      {
        id: w.id,
        fingerprint: w.fingerprint,
        format: w.format,
        status: w.status,
        ...(res.secret ? { secret: res.secret } : {}),
      },
    );
    return 0;
  },
};

export const webhookList: Command = {
  name: "webhook list",
  summary: "List a treasury's webhooks: id, host, format, status, last delivery",
  usage: "carried webhook list <treasury>",
  description:
    "Never shows a URL or a secret, only the host and a random tag the pool chose when the webhook was stored.",
  positionals: [{ name: "treasury", help: "the treasury address" }],
  options: {},
  examples: ["carried webhook list CABC..."],
  async run(args, ctx) {
    const treasury = treasuryArg(args.positionals[0]);
    const { items } = await ctx.client(false).listWebhooks(treasury);
    const lines = items.map(
      (w) =>
        `${w.id}  ${w.fingerprint.padEnd(28)} ${w.format.padEnd(7)} ${w.status}${w.reason ? ` (${w.reason})` : ""}${w.last ? `  last: ${w.last.ok ? "ok" : "failed"} ${w.last.result}` : ""}`,
    );
    emit(ctx, items.length === 0 ? "No webhooks for this treasury." : lines.join("\n"), { items });
    return 0;
  },
};

export const webhookRemove: Command = {
  name: "webhook remove",
  summary: "Remove a webhook (any current signer can; the URL is not needed)",
  usage: "carried webhook remove <treasury> <webhook-id> --key NAME",
  description:
    "The signature names the webhook's id, which carried webhook list shows, so a signer who never saw the URL can remove it.",
  positionals: [
    { name: "treasury", help: "the treasury address" },
    { name: "webhook-id", help: "the id from carried webhook list" },
  ],
  options: { ...KEY_OPTIONS, ...CONFIRM_OPTIONS },
  examples: ["carried webhook remove CABC... 3fa9...  --key alice"],
  async run(args, ctx) {
    const treasury = treasuryArg(args.positionals[0]);
    const id = args.positionals[1];
    if (!id || !/^[0-9a-f]{32}$/.test(id))
      throw new UsageError("Give the webhook id (32 hex characters) from carried webhook list.");
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    await confirmAction(
      {
        verb: "remove",
        token: id.slice(0, 8),
        governance: false,
        question: `Remove webhook ${id} of ${treasury}, signed by ${signer.keypair.publicKey()}?`,
      },
      args.options,
      ctx.io,
    );
    const at = ctx.now();
    const proof = signMessage(
      webhookMessage("remove", { network: ctx.network.name, treasury, target: id, at }),
      signer.keypair,
    );
    await ctx.client(false).removeWebhook(treasury, id, { at, proof });
    emit(ctx, `Removed webhook ${id}.`, { removed: id });
    return 0;
  },
};
