import { adopt } from "./adopt.js";
import { approve, sign } from "./approve.js";
import { attention } from "./attention.js";
import { authority } from "./authority.js";
import {
  auditAttest,
  auditPack,
  auditVerify,
  books,
  booksCheckpoint,
  booksExport,
  booksReport,
  treasuryRegister,
} from "./books.js";
import { cancel, withdraw } from "./cancel.js";
import { treasuryCarryover } from "./carryover.js";
import { check, treasuryAdd, treasuryList } from "./check.js";
import type { Command } from "./command.js";
import { treasuryCreateSmart } from "./create.js";
import { treasuryCreateClassic } from "./create-classic.js";
import { drill } from "./drill.js";
import { execute, exportCommand, importCommand } from "./execute.js";
import { extend } from "./extend.js";
import {
  governAddSigner,
  governExpiry,
  governLimit,
  governRemoveRule,
  governRemoveSigner,
  governThreshold,
} from "./govern.js";
import { governClassic } from "./govern-classic.js";
import { health } from "./health.js";
import { keyImport, keyList, keyNew, keyRemove, keyShow } from "./key.js";
import { orderCancel, orderCreate, orderList, orderTrigger } from "./order.js";
import { payeeAdd, payeeList, payeeRemove } from "./payee.js";
import { preflight } from "./preflight.js";
import { propose, rerun, revoke } from "./propose.js";
import {
  readTokenIssue,
  readTokenList,
  readTokenRevoke,
  readTokenSave,
  treasuryPrivateOff,
  treasuryPrivateOn,
} from "./read-access.js";
import { restore } from "./restore.js";
import { run } from "./run.js";
import { sep7 } from "./sep7.js";
import { slots } from "./slots.js";
import { inspect, verify } from "./verify.js";
import { watch } from "./watch.js";
import { webhookAdd, webhookList, webhookRemove } from "./webhook.js";

export const COMMANDS: readonly Command[] = [
  verify,
  sep7,
  inspect,
  check,
  attention,
  authority,
  drill,
  health,
  extend,
  restore,
  slots,
  payeeAdd,
  payeeList,
  payeeRemove,
  treasuryAdd,
  treasuryList,
  treasuryRegister,
  treasuryCreateSmart,
  treasuryCreateClassic,
  treasuryCarryover,
  books,
  booksExport,
  booksReport,
  booksCheckpoint,
  auditPack,
  auditVerify,
  auditAttest,
  preflight,
  propose,
  rerun,
  adopt,
  approve,
  sign,
  execute,
  run,
  exportCommand,
  importCommand,
  cancel,
  withdraw,
  revoke,
  governClassic,
  governAddSigner,
  governRemoveSigner,
  governThreshold,
  governLimit,
  governExpiry,
  governRemoveRule,
  orderCreate,
  orderList,
  orderTrigger,
  orderCancel,
  watch,
  webhookAdd,
  webhookList,
  webhookRemove,
  treasuryPrivateOn,
  treasuryPrivateOff,
  readTokenIssue,
  readTokenList,
  readTokenRevoke,
  readTokenSave,
  keyNew,
  keyImport,
  keyList,
  keyShow,
  keyRemove,
];

/** Longest command name that starts the argument list: "treasury create classic", then "webhook add", then "webhook". */
export function findCommand(
  argv: readonly string[],
): { command: Command; rest: string[] } | undefined {
  const three = argv.slice(0, 3).join(" ");
  const byThree = COMMANDS.find((c) => c.name === three);
  if (byThree) return { command: byThree, rest: argv.slice(3) };
  const two = argv.slice(0, 2).join(" ");
  const byTwo = COMMANDS.find((c) => c.name === two);
  if (byTwo) return { command: byTwo, rest: argv.slice(2) };
  const one = COMMANDS.find((c) => c.name === argv[0]);
  return one ? { command: one, rest: argv.slice(1) } : undefined;
}
