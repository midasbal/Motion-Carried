import { adopt } from "./adopt.js";
import { approve, sign } from "./approve.js";
import {
  auditPack,
  auditVerify,
  books,
  booksCheckpoint,
  booksExport,
  treasuryRegister,
} from "./books.js";
import { cancel, withdraw } from "./cancel.js";
import type { Command } from "./command.js";
import { execute, exportCommand, importCommand } from "./execute.js";
import { keyImport, keyList, keyNew, keyRemove, keyShow } from "./key.js";
import { payeeAdd, payeeList, payeeRemove } from "./payee.js";
import { preflight } from "./preflight.js";
import { propose, rerun, revoke } from "./propose.js";
import { slots } from "./slots.js";
import { inspect, verify } from "./verify.js";
import { watch } from "./watch.js";
import { webhookAdd, webhookList, webhookRemove } from "./webhook.js";
import { treasuryAdd, treasuryList, xray } from "./xray.js";

export const COMMANDS: readonly Command[] = [
  verify,
  inspect,
  xray,
  slots,
  payeeAdd,
  payeeList,
  payeeRemove,
  treasuryAdd,
  treasuryList,
  treasuryRegister,
  books,
  booksExport,
  booksCheckpoint,
  auditPack,
  auditVerify,
  preflight,
  propose,
  rerun,
  adopt,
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
