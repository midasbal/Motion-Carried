import { approve, cancel, sign, withdraw } from "./approve.js";
import type { Command } from "./command.js";
import { execute, exportCommand, importCommand } from "./execute.js";
import { keyImport, keyList, keyNew, keyRemove, keyShow } from "./key.js";
import { propose, revoke } from "./propose.js";
import { inspect, verify } from "./verify.js";
import { watch } from "./watch.js";
import { webhookAdd, webhookList, webhookRemove } from "./webhook.js";

export const COMMANDS: readonly Command[] = [
  verify,
  inspect,
  propose,
  approve,
  sign,
  execute,
  exportCommand,
  importCommand,
  cancel,
  withdraw,
  revoke,
  watch,
  webhookAdd,
  webhookList,
  webhookRemove,
  keyNew,
  keyImport,
  keyList,
  keyShow,
  keyRemove,
];

/** Longest command name that starts the argument list: "webhook add" before "webhook". */
export function findCommand(
  argv: readonly string[],
): { command: Command; rest: string[] } | undefined {
  const two = argv.slice(0, 2).join(" ");
  const byTwo = COMMANDS.find((c) => c.name === two);
  if (byTwo) return { command: byTwo, rest: argv.slice(2) };
  const one = COMMANDS.find((c) => c.name === argv[0]);
  return one ? { command: one, rest: argv.slice(1) } : undefined;
}
