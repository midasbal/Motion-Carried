import type { DecodedChange, DecodedLine, PolicyParams, RuleArgument } from "../accounts/decode.js";
import type { Scope } from "../accounts/rules.js";
import type { SignerRef } from "../accounts/signers.js";
import { toHex } from "../bytes.js";
import { decodedLinesOf } from "../proposals/decoded.js";
import type { ChunkRecord } from "../proposals/model.js";

/**
 * What a signature changes about the treasury itself, as the lines the independent Rust checker
 * reads from the same bytes (`governance-entry` for a smart account entry, `governance-classic`
 * for a classic transaction). This module reads no bytes: it writes the structured changes of the
 * decode a person reads (`DecodedLine.change`, the data the decode's sentences are written from)
 * as these lines, so what the two programs compare is the decode's own reading on one side and the
 * checker's reading of the bytes on the other. One item for each call or operation that is not a
 * payment; a change they read differently is a stop.
 *
 * Items are joined with `;` in tree order (depth first), or `-` when there are none. Fields of an
 * item are joined with `|`, lists with `,`. An item that starts with `notread` is a call or
 * operation this reading does not know: a function or a contract it has no shape for, or arguments
 * that are not the shape the contract declares. It is never an agreement.
 *
 * Smart account entry, on the entry's own account:
 *   add-signer|<rule>|<signer>                      add_signer(rule, signer)
 *   add-signers|<rule>|<signer>,<signer>            batch_add_signer(rule, signers)
 *   remove-signer|<rule>|<signer id>                remove_signer(rule, signer id)
 *   set-expiry|<rule>|<ledger or ->                 update_context_rule_valid_until(rule, until)
 *   rename-rule|<rule>|<name hex>                   update_context_rule_name(rule, name)
 *   remove-rule|<rule>                              remove_context_rule(rule)
 *   add-rule|<scope>|<name hex>|<until or ->|<signers or ->|<policies or ->
 *   add-policy|<rule>|<policy>|<params>             add_policy(rule, policy, params)
 *   remove-policy|<rule>|<policy id>                remove_policy(rule, policy id)
 *   set-threshold|<policy>|<n>|<account>|<rule>     execute(policy, set_threshold, [n, rule, account])
 *   set-limit|<policy>|<amount>|<account>|<rule>    execute(policy, set_spending_limit, [..])
 * Everything else: `notread|<contract>|<function>`, or `notread|host|create` for a contract
 * creation. The call that an `execute` declares is also made under it as a sub-invocation; that one
 * sub-invocation is not reported twice. A transfer or batch transfer of three arguments on another
 * contract is a payment and is not an item.
 *
 * A signer is `del:<address>` or `ext:<verifier>:<key hex>`; a scope is `default`, `call:<contract>`,
 * `create:<hash hex>` or `ref:<owner>:<tag hex>`; the parameters of the four policies the product
 * pins are `threshold:<n>`, `weighted:<n>:<signer>=<weight>+...`, `limit:<amount>:<period ledgers>`
 * and `order:<payee>:<amount>:<period seconds>:<payments>:<first due>`.
 *
 * Classic transaction, in order, without payments and account creations:
 *   set-options|<source or ->|inflation:<id or ->|clear:<n or ->|set:<n or ->|master:<n or ->|low:<n or ->|med:<n or ->|high:<n or ->|home:<hex or ->|signer:<key>:<weight> or signer:->
 *   bump-sequence|<source or ->|<sequence number>
 *   notread|op|<operation name in lower case>
 */

const joined = <T>(list: readonly T[], one: (x: T) => string): string =>
  list.length === 0 ? "-" : list.map(one).join(",");

const untilText = (until: number | null): string => (until === null ? "-" : String(until));

const signerText = (s: SignerRef): string =>
  s.kind === "delegated" ? `del:${s.address}` : `ext:${s.verifier}:${toHex(s.keyData)}`;

function scopeText(s: Scope): string {
  switch (s.kind) {
    case "default":
      return "default";
    case "call":
      return `call:${s.contract}`;
    case "create":
      return `create:${s.wasmHash}`;
    case "create-ref":
      return `ref:${s.owner}:${s.tag}`;
  }
}

function paramsText(p: PolicyParams): string {
  switch (p.kind) {
    case "threshold":
      return `threshold:${p.threshold}`;
    case "weighted":
      return `weighted:${p.threshold}:${p.weights.length === 0 ? "-" : p.weights.map((w) => `${signerText(w.signer)}=${w.weight}`).join("+")}`;
    case "limit":
      return `limit:${p.limit}:${p.periodLedgers}`;
    case "order":
      return `order:${p.payee}:${p.amount}:${p.periodSeconds}:${p.payments}:${p.firstDue}`;
  }
}

const ruleText = (r: RuleArgument): string =>
  `rule:${[
    r.id,
    scopeText(r.scope),
    r.nameHex,
    untilText(r.until),
    joined(r.signers, signerText),
    joined(r.signerIds, String),
    joined(r.policies, String),
    joined(r.policyIds, String),
  ].join(":")}`;

const optional = (n: number | undefined): string => (n === undefined ? "-" : String(n));

/** One change as the canonical item both programs write. */
export function changeLine(c: DecodedChange): string {
  switch (c.kind) {
    case "add-signer":
      return `add-signer|${c.rule}|${signerText(c.signer)}`;
    case "add-signers":
      return `add-signers|${c.rule}|${joined(c.signers, signerText)}`;
    case "remove-signer":
      return `remove-signer|${c.rule}|${c.signerId}`;
    case "set-expiry":
      return `set-expiry|${c.rule}|${untilText(c.until)}`;
    case "rename-rule":
      return `rename-rule|${c.rule}|${c.nameHex}`;
    case "remove-rule":
      return `remove-rule|${c.rule}`;
    case "add-rule":
      return `add-rule|${scopeText(c.scope)}|${c.nameHex}|${untilText(c.until)}|${joined(c.signers, signerText)}|${joined(c.policies, (p) => `${p.policy}=${paramsText(p.params)}`)}`;
    case "add-policy":
      return `add-policy|${c.rule}|${c.policy}|${paramsText(c.params)}`;
    case "remove-policy":
      return `remove-policy|${c.rule}|${c.policyId}`;
    case "set-threshold":
      return `set-threshold|${c.policy}|${c.threshold}|${c.account}|${ruleText(c.rule)}`;
    case "set-limit":
      return `set-limit|${c.policy}|${c.limit}|${c.account}|${ruleText(c.rule)}`;
    case "set-weight":
      return `set-weight|${c.policy}|${signerText(c.signer)}|${c.weight}|${c.account}|${ruleText(c.rule)}`;
    case "not-read":
      return `notread|${c.contract}|${c.function}`;
    case "not-read-create":
      return "notread|host|create";
    case "set-options":
      return [
        "set-options",
        c.source ?? "-",
        `inflation:${c.inflation ?? "-"}`,
        `clear:${optional(c.clear)}`,
        `set:${optional(c.set)}`,
        `master:${optional(c.master)}`,
        `low:${optional(c.low)}`,
        `med:${optional(c.med)}`,
        `high:${optional(c.high)}`,
        `home:${c.homeHex ?? "-"}`,
        c.signer ? `signer:${c.signer.key}:${c.signer.weight}` : "signer:-",
      ].join("|");
    case "bump-sequence":
      return `bump-sequence|${c.source ?? "-"}|${c.to}`;
    case "not-read-operation":
      return `notread|op|${c.name}`;
  }
}

/** The line for the changes of a decode's lines, in the order the decode lists them; `-` for none. */
export function governanceOfLines(lines: readonly DecodedLine[]): string {
  const items = lines.flatMap((l) => (l.change ? [changeLine(l.change)] : []));
  return items.length === 0 ? "-" : items.join(";");
}

/** What a chunk changes about the treasury, from its decode, as the line the checker answers. */
export const governanceOfChunk = (signable: ChunkRecord["signable"]): string =>
  governanceOfLines(decodedLinesOf(signable));
