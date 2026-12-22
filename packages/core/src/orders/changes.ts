import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { addressCredentials, summarizeContexts } from "../accounts/proposal.js";
import { toHex, utf8 } from "../bytes.js";

/**
 * The standing order rule changes in an authorization entry, read from its bytes by shape only, as
 * one line the independent Rust checker reads the same way (`orders-entry`). The decode that people
 * read says what these changes mean; this line is what the two programs compare, so a change one
 * of them reads as an order and the other does not is a stop.
 *
 *   add|<name hex>|<policy>|<payee>|<amount>|<period seconds>|<payments>|<first due>|<ends at ledger or ->
 *   unreadable|<policy>
 *   remove|<rule id or ?>
 *
 * joined with `;`, or `-` when the entry holds none.
 */
const UNREADABLE = "?";
const FIELDS = ["amount", "first_due", "payee", "payments", "period_seconds"];

const symbolOf = (v: xdr.ScVal): string | undefined =>
  v.type === "scvSymbol" ? v.value.toString() : undefined;

function addressOf(v: xdr.ScVal | undefined): string {
  if (v?.type !== "scvAddress") return UNREADABLE;
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return UNREADABLE;
  }
}

/** The five fields of an order's install parameters, in the order of FIELDS, only when they are exactly those. */
function exactFields(v: xdr.ScVal): string[] | undefined {
  if (v.type !== "scvMap" || !v.map || v.map.length !== FIELDS.length) return undefined;
  const out: (string | undefined)[] = FIELDS.map(() => undefined);
  for (const e of v.map) {
    const key = symbolOf(e.key);
    const at = key === undefined ? -1 : FIELDS.indexOf(key);
    if (at === -1 || out[at] !== undefined) return undefined;
    const val = e.val;
    if (key === "amount" && val.type === "scvI128") out[at] = String(scValToNative(val));
    else if ((key === "first_due" || key === "period_seconds") && val.type === "scvU64") {
      out[at] = String(scValToNative(val));
    } else if (key === "payments" && val.type === "scvU32") out[at] = String(val.value);
    else if (key === "payee" && val.type === "scvAddress") out[at] = addressOf(val);
    else return undefined;
  }
  return out.every((x) => x !== undefined) ? (out as string[]) : undefined;
}

const namesPayee = (v: xdr.ScVal): boolean =>
  v.type === "scvMap" && (v.map ?? []).some((e) => symbolOf(e.key) === "payee");

/** The line for an entry; throws when the entry names no account (the checker answers an error then). */
export function orderChangesOfEntry(entryBase64: string): string {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(entryBase64, "base64");
  const creds = addressCredentials(entry);
  if (!creds) throw new Error("these credentials name no account");
  const account = Address.fromScAddress(creds.address).toString();
  const items: string[] = [];
  for (const c of summarizeContexts(entry)) {
    if (c.contract !== account) continue;
    if (c.function === "add_context_rule" && c.args.length === 5) {
      const nameArg = c.args[1] as xdr.ScVal;
      const nameValue = nameArg.type === "scvString" ? nameArg.value : undefined;
      const name =
        nameValue === undefined
          ? UNREADABLE
          : toHex(typeof nameValue === "string" ? utf8(nameValue) : Uint8Array.from(nameValue));
      const endArg = c.args[2] as xdr.ScVal;
      const ends =
        endArg.type === "scvVoid"
          ? "-"
          : endArg.type === "scvU32"
            ? String(endArg.value)
            : UNREADABLE;
      const policies = c.args[4] as xdr.ScVal;
      if (policies.type !== "scvMap") continue;
      for (const e of policies.map ?? []) {
        const policy = addressOf(e.key);
        const f = exactFields(e.val);
        if (f) {
          const [amount, firstDue, payee, payments, period] = f as [
            string,
            string,
            string,
            string,
            string,
          ];
          items.push(
            `add|${name}|${policy}|${payee}|${amount}|${period}|${payments}|${firstDue}|${ends}`,
          );
        } else if (namesPayee(e.val)) items.push(`unreadable|${policy}`);
      }
    } else if (c.function === "remove_context_rule" && c.args.length === 1) {
      const id = c.args[0] as xdr.ScVal;
      items.push(`remove|${id.type === "scvU32" ? String(id.value) : UNREADABLE}`);
    }
  }
  return items.length === 0 ? "-" : items.join(";");
}
