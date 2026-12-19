#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PoolError, PoolTampered } from "@motion-carried/core";
import { parseArgs, UsageError } from "./args.js";
import { findCommand } from "./commands/registry.js";
import { Declined } from "./confirm.js";
import { GLOBAL_OPTIONS, type GlobalOptions, makeContext } from "./context.js";
import { commandHelp, overview } from "./help.js";
import { type Io, plainIo, processIo } from "./io.js";
import { KeystoreError } from "./keystore.js";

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

/** Run one command line. Returns the exit status: 0 done, 1 failed or declined, 2 misuse. */
export async function run(
  argv: readonly string[],
  rawIo: Io,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  // Everything printed passes the render-boundary filter, whatever command printed it.
  const io = plainIo(rawIo, argv.includes("--json"));
  try {
    if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
      const target = argv[0] === "help" ? findCommand(argv.slice(1)) : undefined;
      io.out(target ? commandHelp(target.command) : overview(version()));
      return 0;
    }
    if (argv[0] === "--version" || argv[0] === "-v") {
      io.out(`${version()}\n`);
      return 0;
    }
    const found = findCommand(argv);
    if (!found) throw new UsageError(`"${argv[0]}" is not a command. Run: carried help`);
    const { command, rest } = found;
    const parsed = parseArgs(rest, { ...command.options, ...GLOBAL_OPTIONS });
    if (parsed.options.help) {
      io.out(commandHelp(command));
      return 0;
    }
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
          : e instanceof UsageError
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
    return e instanceof UsageError ? 2 : 1;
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
}
