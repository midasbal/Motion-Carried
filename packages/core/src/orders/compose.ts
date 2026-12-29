// How a person's choices become the operation that adds a standing order, or removes one. The
// command line and the web app both call these, so an order is composed once.
import { type rpc, StrKey } from "@stellar/stellar-sdk";
import { describeRecipient } from "../accounts/payout.js";
import { readWasmHashes } from "../accounts/pins.js";
import type { RuleView } from "../accounts/rules.js";
import { ruleByToken } from "../govern/compose.js";
import { type GovernOp, NEW_RULE_ID } from "../govern/smart.js";
import type { NetworkConfig } from "../network.js";
import { readContractDecimals } from "../payout/facts.js";
import { InputRefused } from "../refused.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { inputName, say, type Vocabulary } from "../vocabulary.js";
import { dateText, ordersOf } from "./describe.js";
import { defaultOrderName, firstDateText, parseDuration, parseUtcTime } from "./input.js";
import {
  isStandingOrderWasm,
  notDeployedMessage,
  STANDING_ORDER_WASM_HASH,
  standingOrderPolicy,
} from "./pin.js";
import { requirePoliciesReadable } from "./read.js";

/** The token an order pays: "native" for the network's own asset, or a token contract's address. */
export function orderTokenOf(
  text: string | undefined,
  vocabulary: Vocabulary = "command-line",
): string {
  if (!text) {
    throw new InputRefused(
      say(
        vocabulary,
        "Name the token with --token native or --token C... (a token contract).",
        "Name the token: native, or a token contract's C address.",
      ),
    );
  }
  const t = text.trim();
  if (t === "native" || t === "XLM") return TESTNET_CONTRACTS.nativeAsset;
  if (!StrKey.isValidContract(t)) {
    throw new InputRefused(
      `"${t}" is not a token: write native, or the token contract's C address.`,
    );
  }
  return t;
}

/** The policy deployment an order is installed on: the shared one when there is one, else the one named, always checked by its code. */
export async function orderPolicyOf(
  server: rpc.Server,
  network: NetworkConfig,
  named: string | undefined,
): Promise<string> {
  const shared = standingOrderPolicy(network);
  const policy = named ?? shared;
  if (policy === undefined) throw new InputRefused(notDeployedMessage(network));
  if (!StrKey.isValidContract(policy)) {
    throw new InputRefused(`"${policy}" is not a contract address.`);
  }
  const hashes = await readWasmHashes(server, [policy], { fresh: true });
  const code = hashes[policy];
  if (code === undefined) {
    // An archived contract cannot be read either, and anyone can restore one: say how.
    throw new InputRefused(
      `${policy} could not be read from the network, so its code cannot be checked and nothing was built. If its entries are archived, anyone can restore them with no signature of the team's: carried restore ${policy} --key NAME (NAME is a key of the keystore that holds a little test XLM), then run this again. If the address is wrong, give the standing order policy this product has reviewed (code ${STANDING_ORDER_WASM_HASH}).`,
    );
  }
  if (!isStandingOrderWasm(code)) {
    throw new InputRefused(
      `${policy} runs code ${code}, which is not the standing order policy this product has reviewed (${STANDING_ORDER_WASM_HASH}). Nothing was built.`,
    );
  }
  return policy;
}

/** The reads composing an order needs from the network; tests give their own. */
export interface OrderReads {
  /** Refuse when a policy on the treasury cannot be identified by its code. */
  readonly policiesReadable: (rules: readonly RuleView[]) => Promise<void>;
  /** The token's decimals, or undefined when it reports none. */
  readonly decimalsOf: (token: string) => Promise<number | undefined>;
  /** The deployment of the policy to install on, checked by its code. */
  readonly policyOf: (named: string | undefined) => Promise<string>;
}

/** The reads made from the network, as the command line and the web app make them. */
export const chainOrderReads = (server: rpc.Server, network: NetworkConfig): OrderReads => ({
  policiesReadable: (rules) => requirePoliciesReadable(server, rules),
  decimalsOf: (token) => readContractDecimals(server, network, TESTNET_READ_SOURCE, token),
  policyOf: (named) => orderPolicyOf(server, network, named),
});

/** What a person gives to add an order: every field as text or number, as typed. */
export interface OrderCreateInput {
  readonly token?: string;
  readonly to?: string;
  readonly amount?: string;
  readonly every?: string;
  readonly payments?: number;
  /** When the first payment is due, in UTC ("2027-01-03T09:00"). */
  readonly first?: string;
  /** When the first payment is due, counted from the network's clock ("7d"). */
  readonly firstIn?: string;
  readonly name?: string;
  readonly endsDays?: number;
  readonly endsLedger?: number;
  /** A deployment of the policy; default is the shared one. */
  readonly policy?: string;
}

/**
 * The operation that adds an order, from what a person typed. Reads the token's decimals, the
 * policy's code and every policy on the treasury; refuses where the account or the policy would.
 * `parseAmount` is the amount reader of the caller (it words its own refusals).
 */
export async function composeOrderCreate(
  reads: OrderReads,
  run: {
    readonly rules: readonly RuleView[];
    readonly state: { readonly ledger: number; readonly closeTime?: number };
  },
  input: OrderCreateInput,
  parseAmount: (text: string, decimals: number) => bigint,
  /** Told, once and before the policy is read, when the first time was counted from the network's clock: the sentence that says which date that was. */
  onFirstIn: (note: string) => void = () => undefined,
  /** Whose words the refusals and the note use: the command line's flags, or the page's fields. */
  vocabulary: Vocabulary = "command-line",
): Promise<GovernOp[]> {
  await reads.policiesReadable(run.rules);
  const token = orderTokenOf(input.token, vocabulary);
  const to = input.to?.trim();
  if (!to) {
    throw new InputRefused(
      say(
        vocabulary,
        "Name the payee with --to G... (or a C or M address).",
        "Name the payee: a G address (or a C or M address).",
      ),
    );
  }
  try {
    describeRecipient(to);
  } catch (e) {
    throw new InputRefused(e instanceof Error ? e.message : String(e));
  }
  if (input.amount === undefined) {
    throw new InputRefused(
      say(
        vocabulary,
        "Say each payment's amount with --amount AMOUNT (whole units).",
        "Say each payment's amount, in whole units.",
      ),
    );
  }
  if (input.every === undefined) {
    throw new InputRefused(
      say(
        vocabulary,
        "Say the time between payments with --every, for example --every 30d.",
        "Say the least time between two payments, for example 30d.",
      ),
    );
  }
  if (input.payments === undefined) {
    throw new InputRefused(
      say(vocabulary, "Say how many payments with --payments N.", "Say how many payments."),
    );
  }
  if ((input.first === undefined) === (input.firstIn === undefined)) {
    throw new InputRefused(
      say(
        vocabulary,
        "Give exactly one of --first DATE and --first-in TIME: when the first payment is due.",
        "Give exactly one of a date and a length of time from now: when the first payment is due.",
      ),
    );
  }
  if (input.endsDays !== undefined && input.endsLedger !== undefined) {
    throw new InputRefused(
      say(
        vocabulary,
        "Give only one of --ends-days and --ends-ledger.",
        "Give only one of the end in days and the end ledger.",
      ),
    );
  }
  const decimals = await reads.decimalsOf(token);
  if (decimals === undefined) {
    throw new InputRefused(
      "The token did not report its decimals, so the amount cannot be written.",
    );
  }
  const closeTime = run.state.closeTime;
  if (closeTime === undefined) {
    throw new InputRefused(
      "The network's clock was not read, so the first payment's time cannot be set. Try again.",
    );
  }
  const firstDue =
    input.first !== undefined
      ? parseUtcTime(input.first, inputName(vocabulary, "--first"))
      : BigInt(closeTime) +
        parseDuration(input.firstIn as string, inputName(vocabulary, "--first-in"));
  if (input.firstIn !== undefined) {
    onFirstIn(
      say(
        vocabulary,
        `--first-in was counted from the network's clock now: the first payment is due ${dateText(firstDue)}. To confirm this plan with --expect, run it again with --first ${firstDateText(firstDue)}.`,
        `The first payment's time was counted from the network's clock now: it is due ${dateText(firstDue)}.`,
      ),
    );
  }
  const policy = await reads.policyOf(input.policy);
  const validUntil =
    input.endsLedger !== undefined
      ? input.endsLedger
      : input.endsDays !== undefined
        ? run.state.ledger + Math.round(input.endsDays * 17_280)
        : null;
  let amount: bigint;
  try {
    amount = parseAmount(input.amount, decimals);
  } catch (e) {
    throw e instanceof InputRefused
      ? e
      : new InputRefused(e instanceof Error ? e.message : String(e));
  }
  const periodSeconds = parseDuration(input.every, inputName(vocabulary, "--every"));
  return [
    {
      kind: "add-order",
      ruleId: NEW_RULE_ID,
      token,
      policy,
      name: input.name ?? defaultOrderName(to),
      terms: { payee: to, amount, periodSeconds, payments: input.payments, firstDue },
      validUntil,
    },
  ];
}

/** The operation that cancels an order: governance removes its rule. Refused for a rule that is not an order of the pinned policy. */
export function composeOrderCancel(
  rules: readonly RuleView[],
  token: string | undefined,
  vocabulary: Vocabulary = "command-line",
): GovernOp[] {
  if (!token) {
    throw new InputRefused(
      say(vocabulary, "Name the order's rule with --rule NAME_OR_ID.", "Name the order's rule."),
    );
  }
  const rule = ruleByToken(rules, token);
  if (!ordersOf([rule])[0]) {
    throw new InputRefused(
      say(
        vocabulary,
        `Rule ${rule.id} ("${rule.name}") is not a standing order of the pinned policy: use carried govern remove-rule for other rules.`,
        `Rule ${rule.id} ("${rule.name}") is not a standing order of the pinned policy: remove other rules with "Remove a rule".`,
      ),
    );
  }
  return [{ kind: "remove-rule", ruleId: rule.id }];
}
