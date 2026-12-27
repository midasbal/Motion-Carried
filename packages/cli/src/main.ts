#!/usr/bin/env node
import "./node-guard.js";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { InputRefused, PoolError, PoolTampered } from "@motion-carried/core";
import { parseArgs, UsageError } from "./args.js";
import { findCommand } from "./commands/registry.js";
import { Declined } from "./confirm.js";
import { GLOBAL_OPTIONS, type GlobalOptions, makeContext } from "./context.js";
import { commandHelp, groupHelp, groupOf, overview } from "./help.js";
import { type Io, plainIo, processIo } from "./io.js";
import { KeystoreError } from "./keystore.js";
import { refuseOffline } from "./offline.js";

const version = (): string => {
  try {
    const p = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return p.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
};

/** Why the words are not a command, and for an option placed first, where options go. */
function notACommand(words: readonly string[]): string {
  const first = words[0] ?? "";
  return first.startsWith("-")
    ? `"${first}" is an option, and options go after the command (carried <command> ... ${first}). Run: carried help`
    : `"${words.join(" ")}" is not a command. Run: carried help`;
}

/**
 * A line that names no command. A group name alone ("carried key") lists what is in the group,
 * as does asking for its help; anything else is misuse.
 */
function notFound(argv: readonly string[], io: Io): number {
  const end = argv.findIndex((a) => a.startsWith("-"));
  const words = end === -1 ? argv : argv.slice(0, end);
  const group = groupOf(words);
  if (!group) throw new UsageError(notACommand(argv));
  if (argv.includes("--help") || argv.includes("-h")) {
    io.out(groupHelp(group));
    return 0;
  }
  const said = group.name === words.join(" ") ? "" : `"${words.join(" ")}" is not a command. `;
  throw new UsageError(`${said}${groupHelp(group)}`.trimEnd());
}

/**
 * Run one command line. Returns the exit status: 0 done, 1 failed or declined (also `execute
 * --next` when nothing ran), 2 misuse, 3 the books or an audit pack could not be proved or
 * checked against the chain, which is neither a pass nor a failure; `attention --exit-code` answers
 * 5 when something needs attention.
 */
export async function run(
  argv: readonly string[],
  rawIo: Io,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  // Everything printed passes the render-boundary filter, whatever command printed it.
  const io = plainIo(rawIo, argv.includes("--json"));
  try {
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
      io.out(overview(version()));
      return 0;
    }
    if (argv[0] === "help") {
      const topic = argv.slice(1);
      if (topic.length === 0) {
        io.out(overview(version()));
        return 0;
      }
      const target = findCommand(topic);
      const group = groupOf(topic);
      if (target && target.rest.length === 0) io.out(commandHelp(target.command));
      else if (group && group.name === topic.join(" ")) io.out(groupHelp(group));
      else throw new UsageError(notACommand(topic));
      return 0;
    }
    if (argv[0] === "--version" || argv[0] === "-v") {
      io.out(`${version()}\n`);
      return 0;
    }
    const found = findCommand(argv);
    if (!found) return notFound(argv, io);
    const { command, rest } = found;
    const parsed = parseArgs(rest, { ...command.options, ...GLOBAL_OPTIONS });
    if (parsed.options.help) {
      io.out(commandHelp(command));
      return 0;
    }
    // A word the command has no place for is refused, not dropped: `cancel ID1 ID2` would otherwise
    // cancel one and say nothing about the other.
    const places = command.maxPositionals ?? command.positionals.length;
    if (parsed.positionals.length > places) {
      throw new UsageError(
        `Unexpected "${parsed.positionals[places]}". ${command.name} takes ${places === 0 ? "no arguments" : `${places} argument${places === 1 ? "" : "s"}`} (see carried help ${command.name}).`,
      );
    }
    refuseOffline(command, parsed);
    const globals: GlobalOptions = {
      ...(parsed.options.network !== undefined
        ? { network: parsed.options.network as string }
        : {}),
      ...(parsed.options.pool !== undefined ? { pool: parsed.options.pool as string } : {}),
      json: parsed.options.json === true,
      offline: parsed.options.offline === true,
      ...(Array.isArray(parsed.options["passkey-origin"])
        ? { passkeyOrigins: parsed.options["passkey-origin"] as string[] }
        : {}),
    };
    return await command.run(parsed, makeContext(globals, io, env));
  } catch (e) {
    const code =
      e instanceof PoolError
        ? e.code
        : e instanceof PoolTampered
          ? "tampered"
          : e instanceof UsageError || e instanceof InputRefused
            ? "usage"
            : e instanceof Declined
              ? "declined"
              : e instanceof KeystoreError
                ? "keystore"
                : "error";
    const message = e instanceof Error ? e.message : typeof e === "string" ? e : safeJson(e);
    // With --json a failure is also one JSON object, so a script can tell a refusal from a crash.
    if (argv.includes("--json")) io.out(`${JSON.stringify({ error: { code, message } })}\n`);
    else io.err(`${e instanceof PoolError ? `${message} (${e.code})` : message}\n`);
    return e instanceof UsageError || e instanceof InputRefused ? 2 : 1;
  }
}

/** A thrown value that is not an Error, as text: the RPC client rejects with plain objects at times. */
function safeJson(e: unknown): string {
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e);
  }
}

/** True when this file is the program being run, also through the symlink npm makes for a bin. */
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = await run(process.argv.slice(2), processIo());
  // A parent that wrote the passphrase and kept the pipe open must not keep the finished command alive.
  process.stdin.pause();
  (process.stdin as { unref?: () => void }).unref?.();
}
