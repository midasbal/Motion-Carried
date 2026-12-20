import {
  PoolError,
  READ_TOKEN_DEFAULT_SECONDS,
  READ_TOKEN_MAX_SECONDS,
  READ_TOKEN_PATTERN,
  type ReadTokenKind,
  readAccessMessage,
  readTokenTarget,
  signMessage,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import { privateReadsHint } from "../private-hint.js";
import {
  forgetReadTokens,
  loadReadTokens,
  poolKey,
  type StoredReadToken,
  saveReadToken,
} from "../read-tokens.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit, treasuryAddress } from "./shared.js";

const DAY = 86400;
const day = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 10);
const TOKEN_ID = /^[0-9a-f]{16}$/;

/** The last characters of the address: a short code that names the treasury this signature is for. */
const tail = (treasury: string): string => treasury.slice(-8);

async function switchPrivate(
  on: boolean,
  args: Parameters<Command["run"]>[0],
  ctx: Parameters<Command["run"]>[1],
): Promise<number> {
  const treasury = treasuryAddress(args.positionals[0]);
  const signer = await loadSigner(args.options, ctx.network, ctx.io);
  ctx.io.err(
    on
      ? `Turn private reads on for ${treasury}: the pool will then answer reads of this treasury (proposals, labels, approvals, events, feed, books) only with a read token. Signed by ${signer.keypair.publicKey()}\n`
      : `Turn private reads off for ${treasury}: reads become public again and every read token of this treasury is revoked. Signed by ${signer.keypair.publicKey()}\n`,
  );
  await confirmAction(
    {
      verb: on ? "turn on" : "turn off",
      token: tail(treasury),
      governance: false,
      question: `Turn private reads ${on ? "on" : "off"} for ${treasury}?`,
    },
    args.options,
    ctx.io,
  );
  const at = ctx.now();
  const proof = signMessage(
    readAccessMessage(on ? "on" : "off", {
      network: ctx.network.name,
      treasury,
      target: "none",
      at,
    }),
    signer.keypair,
  );
  await ctx.client(false).setPrivateReads(treasury, on, { at, proof });
  if (on) {
    emit(
      ctx,
      `Private reads are on for ${treasury}. Issue a read token for each person and machine that reads it: carried treasury read-token issue ${treasury} --key NAME`,
      { treasury, private: true },
    );
    return 0;
  }
  const scope = { pool: poolKey(ctx.poolUrl()), network: ctx.network.name, treasury };
  const forgot = forgetReadTokens(ctx.stateDir, scope);
  emit(
    ctx,
    `Private reads are off for ${treasury}; its read tokens are revoked${forgot ? " and forgotten on this machine" : ""}.`,
    { treasury, private: false },
  );
  return 0;
}

export const treasuryPrivateOn: Command = {
  name: "treasury private on",
  summary: "Turn private reads on for a treasury (a current signer signs)",
  usage: "carried treasury private on <treasury> --key NAME",
  description:
    "With private reads on, the pool answers every read of the treasury's proposals, labels, approvals, events, feed and books only to someone holding a read token, and answers anyone else as it does for an address it has never seen. Writes keep their current checks. It protects pending plans from the public and from other users of the pool; the pool's operator can still read everything, and a payment is public on the chain once it is paid. Run your own pool to exclude the operator. Any current signer can turn it on; carried treasury read-token issue then makes the tokens.",
  positionals: [{ name: "treasury", help: "the treasury address" }],
  options: { ...KEY_OPTIONS, ...CONFIRM_OPTIONS },
  examples: ["carried treasury private on CABC... --key alice"],
  run: (args, ctx) => switchPrivate(true, args, ctx),
};

export const treasuryPrivateOff: Command = {
  name: "treasury private off",
  summary: "Turn private reads off again and revoke every read token (a current signer signs)",
  usage: "carried treasury private off <treasury> --key NAME",
  description:
    "The treasury's proposals, events, feed and books become readable by anyone who knows its address, and every read token of the treasury is revoked, feed tokens included. This machine's copies are forgotten.",
  positionals: [{ name: "treasury", help: "the treasury address" }],
  options: { ...KEY_OPTIONS, ...CONFIRM_OPTIONS },
  examples: ["carried treasury private off CABC... --key alice"],
  run: (args, ctx) => switchPrivate(false, args, ctx),
};

export const readTokenIssue: Command = {
  name: "treasury read-token issue",
  summary: "Issue a read token for a private treasury (a current signer signs)",
  usage: "carried treasury read-token issue <treasury> --key NAME [--feed] [--days N]",
  description: `The token is random and names the signer who issued it; it stops working when the signer is removed from the treasury, when it expires (--days, default ${READ_TOKEN_DEFAULT_SECONDS / DAY}, at most ${READ_TOKEN_MAX_SECONDS / DAY}) or when it is revoked. A bearer token is kept on this machine, sent automatically with every read of this treasury, and printed here once so that it can be handed to a colleague, who keeps it with carried treasury read-token save. With --feed it is a feed token instead: it reads the Atom feed and nothing else, goes into the feed URL printed here once (a feed reader cannot send a header) and is not kept. A URL ends up in logs, browser history and the feed reader's settings: treat it as a secret and revoke it if it leaks.`,
  positionals: [{ name: "treasury", help: "the treasury address" }],
  options: {
    feed: {
      type: "boolean",
      help: "issue a feed token and print the feed URL, instead of a bearer token",
    },
    days: {
      type: "number",
      value: "N",
      help: `days the token lives (default ${READ_TOKEN_DEFAULT_SECONDS / DAY}, at most ${READ_TOKEN_MAX_SECONDS / DAY})`,
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried treasury read-token issue CABC... --key alice",
    "carried treasury read-token issue CABC... --key alice --feed --days 7",
  ],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const days = (args.options.days as number | undefined) ?? READ_TOKEN_DEFAULT_SECONDS / DAY;
    if (!Number.isInteger(days) || days < 1 || days > READ_TOKEN_MAX_SECONDS / DAY) {
      throw new UsageError(`--days is a whole number from 1 to ${READ_TOKEN_MAX_SECONDS / DAY}.`);
    }
    const kind: ReadTokenKind = args.options.feed === true ? "feed" : "bearer";
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    ctx.io.err(
      `Issue a ${kind === "feed" ? "feed" : "read"} token for ${treasury}, valid ${days} days, signed by ${signer.keypair.publicKey()}\n`,
    );
    await confirmAction(
      {
        verb: "issue",
        token: tail(treasury),
        governance: false,
        question: `Issue this ${kind} token?`,
      },
      args.options,
      ctx.io,
    );
    const at = ctx.now();
    const lifetimeSeconds = days * DAY;
    const proof = signMessage(
      readAccessMessage("issue", {
        network: ctx.network.name,
        treasury,
        target: readTokenTarget(kind, lifetimeSeconds),
        at,
      }),
      signer.keypair,
    );
    const { token, info } = await ctx.client(false).issueReadToken(treasury, {
      kind,
      lifetimeSeconds,
      at,
      proof,
    });
    const until = day(info.expiresAt);
    const base = { id: info.id, kind, issuer: info.issuer, expiresAt: info.expiresAt };
    if (kind === "feed") {
      const url = `${ctx.poolUrl().replace(/\/+$/, "")}/v1/treasuries/${treasury}/feed.atom?token=${token}`;
      emit(
        ctx,
        `Feed token ${info.id}, valid until ${until}. The feed URL is shown once and not kept (it is a secret, and URLs end up in logs):\n${url}\nRevoke it with: carried treasury read-token revoke ${treasury} ${info.id} --key NAME`,
        { ...base, token, url },
      );
      return 0;
    }
    let kept =
      "It is kept on this machine and sent automatically with every read of this treasury.";
    try {
      saveReadToken(
        ctx.stateDir,
        {
          pool: poolKey(ctx.poolUrl()),
          network: ctx.network.name,
          treasury,
          token,
          id: info.id,
          issuer: info.issuer,
          issuedAt: info.issuedAt,
          expiresAt: info.expiresAt,
        },
        ctx.now(),
      );
    } catch (e) {
      kept = `It could NOT be kept on this machine (${e instanceof Error ? e.message : String(e)}), so keep this copy: carried treasury read-token save ${treasury}`;
    }
    emit(
      ctx,
      `Read token ${info.id}, valid until ${until}, shown once:\n${token}\n${kept}\nA colleague keeps it with: carried treasury read-token save ${treasury}`,
      { ...base, token },
    );
    return 0;
  },
};

export const readTokenList: Command = {
  name: "treasury read-token list",
  summary: "List a private treasury's read tokens: id, kind, issuer, expiry (no secrets)",
  usage: "carried treasury read-token list <treasury>",
  description:
    "Needs a read token itself: the pool answers a reader without one as it answers an address it has never seen. The secrets are never shown, only each token's id, kind, issuing signer and life; a token kept on this machine is marked.",
  positionals: [{ name: "treasury", help: "the treasury address" }],
  options: {},
  examples: ["carried treasury read-token list CABC..."],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const { items } = await ctx.client(false).listReadTokens(treasury);
    if (items.length === 0) privateReadsHint(ctx, treasury);
    const held = new Set(
      loadReadTokens(ctx.stateDir)
        .filter(
          (t) =>
            t.pool === poolKey(ctx.poolUrl()) &&
            t.network === ctx.network.name &&
            t.treasury === treasury,
        )
        .map((t) => t.id),
    );
    const status = (i: (typeof items)[number]): string =>
      i.revokedAt !== undefined
        ? "revoked"
        : i.expiresAt <= ctx.now()
          ? "expired"
          : `until ${day(i.expiresAt)}`;
    const lines = items.map(
      (i) =>
        `${i.id}  ${i.kind.padEnd(6)} ${status(i).padEnd(16)} issued by ${i.issuer}${held.has(i.id) ? "  (kept on this machine)" : ""}`,
    );
    emit(ctx, items.length === 0 ? "No read tokens listed." : lines.join("\n"), { items });
    return 0;
  },
};

export const readTokenRevoke: Command = {
  name: "treasury read-token revoke",
  summary: "Revoke a read token at once (any current signer signs)",
  usage: "carried treasury read-token revoke <treasury> <token-id> --key NAME",
  description:
    "The signature names the token's id, which carried treasury read-token list shows, so a signer who never saw the token can revoke it. The pool refuses the token from the next read on.",
  positionals: [
    { name: "treasury", help: "the treasury address" },
    { name: "token-id", help: "the id from carried treasury read-token list (16 hex characters)" },
  ],
  options: { ...KEY_OPTIONS, ...CONFIRM_OPTIONS },
  examples: ["carried treasury read-token revoke CABC... 3fa9c1d20b7e4a55 --key alice"],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const id = args.positionals[1];
    if (!id || !TOKEN_ID.test(id)) {
      throw new UsageError(
        "Give the token id (16 hex characters) from carried treasury read-token list.",
      );
    }
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    await confirmAction(
      {
        verb: "revoke",
        token: id.slice(0, 8),
        governance: false,
        question: `Revoke read token ${id} of ${treasury}, signed by ${signer.keypair.publicKey()}?`,
      },
      args.options,
      ctx.io,
    );
    const at = ctx.now();
    const proof = signMessage(
      readAccessMessage("revoke", { network: ctx.network.name, treasury, target: id, at }),
      signer.keypair,
    );
    await ctx.client(false).revokeReadToken(treasury, id, { at, proof });
    const scope = { pool: poolKey(ctx.poolUrl()), network: ctx.network.name, treasury };
    forgetReadTokens(ctx.stateDir, scope, id);
    emit(ctx, `Revoked read token ${id}.`, { revoked: id });
    return 0;
  },
};

export const readTokenSave: Command = {
  name: "treasury read-token save",
  summary: "Keep a read token a colleague handed over, so every read of the treasury sends it",
  usage: "carried treasury read-token save <treasury> [--token-stdin]",
  description:
    "The token is asked without echo, or read from the first line of standard input with --token-stdin. It is never an argument, where the shell history and the process list would keep it. The pool is asked whether it accepts the token for this treasury before anything is kept, and the file is private to you (mode 600). A feed token is a URL for a feed reader and is not kept here.",
  positionals: [{ name: "treasury", help: "the treasury address" }],
  options: {
    "token-stdin": {
      type: "boolean",
      help: "read the token from standard input instead of asking",
    },
  },
  examples: [
    "carried treasury read-token save CABC...",
    "pbpaste | carried treasury read-token save CABC... --token-stdin",
  ],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    let token: string;
    if (args.options["token-stdin"] === true) token = (await ctx.io.stdinLine()).trim();
    else if (ctx.io.terminal) {
      token = (await ctx.io.terminal.ask("Read token (not shown): ", { hidden: true })).trim();
    } else throw new UsageError("There is no terminal to ask the token on. Give --token-stdin.");
    if (token.startsWith("mcf_")) {
      throw new UsageError(
        "That is a feed token: it belongs in a feed reader's URL and cannot be sent as a header. Nothing was kept.",
      );
    }
    if (!READ_TOKEN_PATTERN.test(token)) {
      throw new UsageError("That is not a read token (mcr_, then 16 and 64 hex characters).");
    }
    const id = token.split("_")[1] as string;
    // The pool is asked with this token alone: a token it does not accept for this treasury is not kept.
    let info: StoredReadToken | undefined;
    try {
      const { items } = await ctx.client(false, [token]).listReadTokens(treasury);
      const found = items.find((i) => i.id === id && i.kind === "bearer");
      if (found && found.revokedAt === undefined && found.expiresAt > ctx.now()) {
        info = {
          pool: poolKey(ctx.poolUrl()),
          network: ctx.network.name,
          treasury,
          token,
          id,
          issuer: found.issuer,
          issuedAt: found.issuedAt,
          expiresAt: found.expiresAt,
        };
      }
    } catch (e) {
      if (!(e instanceof PoolError) || e.code === "chain_unavailable") throw e;
    }
    if (!info) {
      throw new UsageError(
        `The pool does not accept this token for ${treasury} (it may be revoked, expired, for another treasury or another pool, or its issuer is no longer a signer). Nothing was kept.`,
      );
    }
    saveReadToken(ctx.stateDir, info, ctx.now());
    emit(
      ctx,
      `Kept read token ${id} for ${treasury}, valid until ${day(info.expiresAt)}. It is sent automatically with every read of this treasury.`,
      { id, treasury, expiresAt: info.expiresAt },
    );
    return 0;
  },
};
