import { type Parsed, UsageError } from "./args.js";
import type { Command } from "./commands/command.js";

/**
 * The commands that never need a network, and for each the options that make it need one. A
 * command not named here reads a chain or a pool, and `--offline` is refused for it before it
 * starts: one rule in one place, so no command carries its own refusal and none can forget it.
 */
const WORKS_OFFLINE: Readonly<Record<string, readonly string[]>> = {
  verify: [],
  inspect: [],
  sign: [],
  "treasury list": [],
  "payee add": [],
  "payee list": [],
  "payee remove": [],
  "key new": ["fund"],
  "key import": [],
  "key list": [],
  "key show": [],
  "key remove": [],
};

export const offlineCommandNames = (): readonly string[] => Object.keys(WORKS_OFFLINE);

/** Throws one sentence when `--offline` was given to a command (or an option of it) that needs the network. */
export function refuseOffline(command: Command, parsed: Parsed): void {
  if (parsed.options.offline !== true) return;
  const needs = WORKS_OFFLINE[command.name];
  if (needs === undefined) {
    throw new UsageError(
      `carried ${command.name} needs the network, and --offline forbids that: run it again without --offline.`,
    );
  }
  const used = needs.find((o) => parsed.options[o] !== undefined && parsed.options[o] !== false);
  if (used !== undefined) {
    throw new UsageError(
      `carried ${command.name} --${used} needs the network, and --offline forbids that: run it again without --offline.`,
    );
  }
}
