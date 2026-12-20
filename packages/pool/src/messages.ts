import {
  canonicalJson,
  type PoolEvent,
  plain,
  type ReadTokenKind,
  replaceControls,
  type WebhookFormat,
} from "@motion-carried/core";

/** The largest body a delivery sends. A label is dropped before a body goes past it. */
export const MAX_BODY_BYTES = 4096;
const LABEL_MAX = 80;

const short = (address: string): string => `${address.slice(0, 4)}...${address.slice(-4)}`;

const approvalsText = (e: PoolEvent): string => {
  const a = e.approvals;
  if (!a) return "";
  return a.need === null ? `${a.have} approvals` : `${a.have} of ${a.need} approvals`;
};

/** The public explorer page of a transaction: a place that exists for every transaction. */
export const explorerLink = (network: string, tx: string): string =>
  `https://stellar.expert/explorer/${network === "mainnet" ? "public" : "testnet"}/tx/${tx}`;

/** A page for the proposal itself, only when the operator configured where such pages live. */
export function proposalLink(template: string, e: PoolEvent): string | undefined {
  if (template === "") return undefined;
  return template.replaceAll("{id}", e.proposal).replaceAll("{treasury}", e.treasury);
}

/** The link an event carries: its transaction when it has one, else the configured proposal page. */
export const linkFor = (e: PoolEvent, template: string): string | undefined =>
  e.tx ? explorerLink(e.network, e.tx) : proposalLink(template, e);

/** What a proposal's chunks are called: payments for a payout, steps for anything else. */
const stepWord = (e: PoolEvent): string => (e.purpose === "payout" ? "payments" : "steps");
const oneStep = (e: PoolEvent): string => (e.purpose === "payout" ? "payment" : "step");

/** What happened to the treasury's webhooks, in plain words. */
function webhookSentence(e: PoolEvent): string {
  const w = e.webhook;
  const treasury = `${e.network} treasury ${short(e.treasury)}`;
  if (!w) return `A webhook of ${treasury} changed.`;
  const hooks = `${w.active} of ${w.total} webhooks active now`;
  return w.action === "removed"
    ? `A webhook of ${treasury} was removed by ${w.by} (${hooks}).`
    : `A webhook of ${treasury} was registered or registered again by ${w.by} (${hooks}). Registering again replaces its secret.`;
}

const tokenWord = (kind: ReadTokenKind): string => (kind === "feed" ? "feed token" : "read token");

/** What happened to who may read the treasury, in plain words. A token is named by id and kind, never by value. */
function accessSentence(e: PoolEvent): string {
  const a = e.access;
  const treasury = `${e.network} treasury ${short(e.treasury)}`;
  if (!a) return `Who may read ${treasury} changed.`;
  const tokens = `${a.active} read ${a.active === 1 ? "token" : "tokens"} active now`;
  const named = a.token ? `${tokenWord(a.token.kind)} ${a.token.id}` : "a read token";
  switch (a.action) {
    case "on":
      return `Private reads of ${treasury} were turned on by ${a.by}. From now on its proposals, books and events need a read token.`;
    case "off":
      return `Private reads of ${treasury} were turned off by ${a.by}. Every read token was revoked and the treasury can be read by anyone who knows its address.`;
    case "issue":
      return `${named} was issued for ${treasury} by ${a.by} (${tokens}).`;
    case "revoke":
      return `${named} of ${treasury} was revoked by ${a.by} (${tokens}).`;
  }
}

/** What happened, in numbers and plain words. No payee, amount or label. */
export function sentence(e: PoolEvent): string {
  if (e.type === "webhook.changed") return webhookSentence(e);
  if (e.type === "access.changed") return accessSentence(e);
  const who = `Proposal ${e.short} (${e.network}, treasury ${short(e.treasury)})`;
  const parts = e.chunks ? `${e.chunks.done} of ${e.chunks.total} ${stepWord(e)}` : "";
  switch (e.type) {
    case "proposal.created":
      return `${who} was created${e.approvals ? `: ${approvalsText(e)} so far` : ""}.`;
    case "approval.added":
      return `${who} now has ${approvalsText(e)}.`;
    case "approval.withdrawn":
      return `${who}: an approval was withdrawn from this pool's record${e.approvals ? `, leaving ${approvalsText(e)}` : ""}. A copy already shared can still be used until the proposal expires.`;
    case "proposal.ready":
      return `${who} has every approval it needs${e.approvals ? ` (${approvalsText(e)})` : ""} and is ready to run.`;
    case "chunk.executed":
      return `${who}: ${parts} executed on chain.`;
    case "proposal.executed":
      return `${who} was fully executed on chain${e.chunks ? ` (${e.chunks.total} ${stepWord(e)})` : ""}.`;
    case "chunk.consumed":
      return `${who}: a ${oneStep(e)}'s authorization was used on chain but no matching transaction is known yet. Do not send it again.`;
    case "proposal.stopped":
      return `${who} stopped after ${parts}: the rest can no longer run as approved (reason: ${plain(e.reason ?? "unknown")}).`;
    case "proposal.expired":
      return `${who} expired.`;
    case "proposal.invalidated":
      return `${who} can no longer run as approved (reason: ${plain(e.reason ?? "unknown")}).`;
    case "proposal.cancelled":
      return `${who} was cancelled.`;
  }
}

const accessHeadline = (e: PoolEvent): string => {
  switch (e.access?.action) {
    case "on":
      return "private reads turned on";
    case "off":
      return "private reads turned off";
    case "issue":
      return `a ${e.access.token?.kind === "feed" ? "feed" : "read"} token was issued`;
    case "revoke":
      return `a ${e.access.token?.kind === "feed" ? "feed" : "read"} token was revoked`;
    default:
      return "read access changed";
  }
};

/** A short line for a feed entry title. */
export function headline(e: PoolEvent): string {
  if (e.type === "webhook.changed") {
    return `Treasury ${short(e.treasury)}: a webhook was ${e.webhook?.action === "removed" ? "removed" : "registered"}`;
  }
  if (e.type === "access.changed") return `Treasury ${short(e.treasury)}: ${accessHeadline(e)}`;
  switch (e.type) {
    case "proposal.created":
      return `Proposal ${e.short} created`;
    case "approval.added":
      return `Proposal ${e.short}: ${approvalsText(e)}`;
    case "approval.withdrawn":
      return `Proposal ${e.short}: an approval was withdrawn`;
    case "proposal.ready":
      return `Proposal ${e.short} is ready to run`;
    case "chunk.executed":
      return `Proposal ${e.short}: ${e.chunks?.done ?? "?"} of ${e.chunks?.total ?? "?"} ${stepWord(e)} executed`;
    case "proposal.executed":
      return `Proposal ${e.short} executed`;
    case "chunk.consumed":
      return `Proposal ${e.short}: a ${oneStep(e)} was used on chain, transaction unknown`;
    case "proposal.stopped":
      return `Proposal ${e.short} stopped`;
    case "proposal.expired":
      return `Proposal ${e.short} expired`;
    case "proposal.invalidated":
      return `Proposal ${e.short} can no longer run`;
    case "proposal.cancelled":
      return `Proposal ${e.short} cancelled`;
  }
}

export const withoutControls = (s: string): string => replaceControls(s, "", "\t\n\r");

/** A label made safe to show: no control characters, one line, a fixed length. */
export function cleanLabel(label: string): string {
  const flat = replaceControls(label, " ").replace(/\s+/g, " ").trim();
  return flat.length > LABEL_MAX ? `${flat.slice(0, LABEL_MAX - 3)}...` : flat;
}

const discordEscape = (s: string): string => s.replace(/[\\*_~`|>[\]()@#:<]/g, (c) => `\\${c}`);

/**
 * Free text made safe for a receiver that takes the Slack format (Slack itself, Mattermost and
 * others that copy it). Slack marks mentions and links with < >, but several copies also act on a
 * bare @here, @channel or @name, on backticks, on [text](url) links and on bare web addresses. So
 * the text loses every character that starts one of those: & < > go to their entities, @ and
 * backticks and square brackets become look-alike characters, and a web address is broken after
 * its scheme so it is not linked. The text stays readable; it can no longer notify anyone or link
 * anywhere. A receiver with some other mention syntax is not covered by this.
 */
export function slackSafe(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "\uff20")
    .replace(/`/g, "'")
    .replace(/\[/g, "\uff3b")
    .replace(/\]/g, "\uff3d")
    .replace(/:\/\//g, ":\u200b//")
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\u200b.`);
}

export interface Rendered {
  readonly body: string;
  readonly contentType: string;
}

/**
 * The body of one delivery, in the receiver's own format. The chat formats carry the sentence and
 * the link. Discord is told to parse no mentions at all; for the Slack format the label is made
 * safe with `slackSafe`, which removes what Slack and the receivers that copy it read as a mention
 * or a link. Labels only appear when the webhook asked for them.
 */
export function render(
  format: WebhookFormat,
  e: PoolEvent,
  opts: { readonly label?: string; readonly link?: string },
): Rendered {
  const make = (label: string | undefined): Rendered => {
    const text = sentence(e);
    const link = opts.link;
    if (format === "json") {
      return {
        contentType: "application/json",
        body: canonicalJson({
          event: e,
          ...(label ? { label } : {}),
          ...(link ? { link } : {}),
        }),
      };
    }
    if (format === "discord") {
      const withLabel = label ? `${text} Label: ${discordEscape(label)}` : text;
      return {
        contentType: "application/json",
        body: canonicalJson({
          content: link ? `${withLabel} ${link}` : withLabel,
          allowed_mentions: { parse: [] },
          username: "Motion Carried",
        }),
      };
    }
    const withLabel = slackSafe(label ? `${text} Label: ${label}` : text);
    return {
      contentType: "application/json",
      // The link is ours (an explorer page or the operator's template): only the entities change.
      body: canonicalJson({
        text: link
          ? `${withLabel} ${link.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}`
          : withLabel,
      }),
    };
  };
  const label = opts.label ? cleanLabel(opts.label) : undefined;
  const full = make(label);
  if (Buffer.byteLength(full.body) <= MAX_BODY_BYTES) return full;
  return make(undefined);
}
