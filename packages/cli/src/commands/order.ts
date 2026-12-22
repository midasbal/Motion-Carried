import {
  assertSigningAllowed,
  dateText,
  describeRecipient,
  formatUnits,
  isStandingOrderWasm,
  NEW_RULE_ID,
  notDeployedMessage,
  OrderReconciliationFailed,
  OrderRefused,
  type OrderStatus,
  ordersOf,
  type PayeeLine,
  payeeWords,
  plain,
  readAccountRules,
  readContractDecimals,
  readTokenUnits,
  readWasmHashes,
  requirePoliciesReadable,
  STANDING_ORDER_WASM_HASH,
  simulateOrderPayment,
  standingOrderPolicy,
  stateText,
  statusOf,
  TESTNET_CONTRACTS,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  triggerLine,
  triggerOrder,
  type UnitFormat,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import type { Ctx } from "../context.js";
import { defaultOrderName, parseDuration, parseUtcTime } from "../order-input.js";
import { preflightPayout } from "../payout.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { COMMON, NOTE, ruleByToken, runGovern, TREASURY, treasuryOf } from "./govern.js";
import { emit, parseAmount } from "./shared.js";

const RULE = {
  rule: {
    type: "string",
    value: "NAME_OR_ID",
    help: "the order's rule, by its name or its number (carried order list TREASURY shows them)",
  },
} as const;

/** The token an order pays: "native" for the network's own asset, or a token contract address. */
function tokenOf(text: string | undefined): string {
  if (!text)
    throw new UsageError("Name the token with --token native or --token C... (a token contract).");
  const t = text.trim();
  if (t === "native" || t === "XLM") return TESTNET_CONTRACTS.nativeAsset;
  if (!StrKey.isValidContract(t)) {
    throw new UsageError(`"${t}" is not a token: write native, or the token contract's C address.`);
  }
  return t;
}

/** The policy deployment an order is installed on: the shared one when there is one, else the one named, always checked by its code. */
async function policyOf(ctx: Ctx, named: string | undefined): Promise<string> {
  const shared = standingOrderPolicy(ctx.network);
  const policy = named ?? shared;
  if (policy === undefined) throw new UsageError(notDeployedMessage(ctx.network));
  if (!StrKey.isValidContract(policy))
    throw new UsageError(`"${policy}" is not a contract address.`);
  const hashes = await readWasmHashes(ctx.rpc(), [policy], { fresh: true });
  const code = hashes[policy];
  if (code === undefined || !isStandingOrderWasm(code)) {
    throw new UsageError(
      `${policy} ${code === undefined ? "could not be read from the network" : `runs code ${code}`}, which is not the standing order policy this product has reviewed (${STANDING_ORDER_WASM_HASH}). Nothing was built.`,
    );
  }
  return policy;
}

async function unitsOf(ctx: Ctx, tokens: readonly string[]): Promise<Record<string, UnitFormat>> {
  const units: Record<string, UnitFormat> = {
    [TESTNET_CONTRACTS.nativeAsset]: { symbol: "XLM", decimals: 7 },
  };
  const rest = tokens.filter((t) => units[t] === undefined);
  if (rest.length > 0) {
    try {
      Object.assign(
        units,
        (await readTokenUnits(ctx.rpc(), ctx.network, TESTNET_READ_SOURCE, rest)).units,
      );
    } catch {
      // amounts of a token whose units were not read are shown in base units
    }
  }
  return units;
}

const WORDS: Record<OrderStatus, string> = {
  waiting: "waiting",
  due: "DUE: anyone may send it now",
  overdue: "OVERDUE: due and not sent",
  finished: "finished",
};

export const orderCreate: Command = {
  name: "order create",
  summary: "Propose a standing order: one exact payment, repeated, that anyone may send",
  usage:
    "carried order create <treasury> --token native|C... --to PAYEE --amount AMOUNT --every 30d --payments N (--first DATE | --first-in 7d) [--name TEXT] [--ends-days N | --ends-ledger N] [--policy C...] --key NAME",
  description: `Builds a governance proposal that adds a rule to the treasury with no signers whose only policy is the standing order policy: from the first due time, anyone may send exactly this payment to exactly this payee, no sooner than every period, for this many payments. Nobody signs for a payment, so the treasury's approvers decide it once, here: the amount times the number of payments is committed outside the payout limit. The plan states the longest period and wait the network keeps an order alive for today and refuses an order beyond it, and it is refused when the treasury has a rule anyone can use without a signature, a rule scoped to the policy, or orders of another deployment of the policy. The policy's code is checked on the network against the reviewed build. ${NOTE}`,
  positionals: TREASURY,
  options: {
    token: {
      type: "string",
      value: "TOKEN",
      help: "what is paid: native, or a token contract's C address",
    },
    to: {
      type: "string",
      value: "PAYEE",
      help: "the one payee: a G, C or M address (a memo id in an M address must match exactly)",
    },
    amount: {
      type: "string",
      value: "AMOUNT",
      help: "each payment, in whole units of the token (1500 or 12.5)",
    },
    every: {
      type: "string",
      value: "TIME",
      help: "the least time between two payments: 90s, 45m, 12h, 30d or 2w",
    },
    payments: { type: "number", value: "N", help: "how many payments in all (1 to 1000)" },
    first: {
      type: "string",
      value: "DATE",
      help: "when the first payment is due, in UTC: 2027-01-03 or 2027-01-03T09:00",
    },
    "first-in": {
      type: "string",
      value: "TIME",
      help: "when the first payment is due, from now: 7d",
    },
    name: {
      type: "string",
      value: "TEXT",
      help: "the rule's name (at most 20 bytes; default order- and the payee's first and last four characters)",
    },
    "ends-days": {
      type: "number",
      value: "N",
      help: "end the rule this many days from now (default: it never ends; the order stops by itself after its last payment)",
    },
    "ends-ledger": { type: "number", value: "N", help: "end the rule at this ledger" },
    policy: {
      type: "string",
      value: "C...",
      help: "a deployment of the standing order policy (default: the product's shared one, once there is one); its code is checked",
    },
    ...COMMON,
  },
  examples: [
    "carried order create CABC... --token native --to GDEF... --amount 1500 --every 30d --payments 12 --first 2027-01-03T09:00 --key alice",
  ],
  run: (args, ctx) => {
    // Said before anything is read: with no deployment to install, there is nothing to plan.
    if (args.options.policy === undefined && standingOrderPolicy(ctx.network) === undefined) {
      throw new UsageError(notDeployedMessage(ctx.network));
    }
    return runGovern(ctx, args, "order-create", async (run) => {
      const o = args.options;
      try {
        await requirePoliciesReadable(ctx.rpc(), run.rules);
      } catch (e) {
        if (e instanceof OrderRefused) throw new UsageError(e.message);
        throw e;
      }
      const token = tokenOf(o.token as string | undefined);
      const to = (o.to as string | undefined)?.trim();
      if (!to) throw new UsageError("Name the payee with --to G... (or a C or M address).");
      try {
        describeRecipient(to);
      } catch (e) {
        throw new UsageError(e instanceof Error ? e.message : String(e));
      }
      if (o.amount === undefined)
        throw new UsageError("Say each payment's amount with --amount AMOUNT (whole units).");
      if (o.every === undefined)
        throw new UsageError(
          "Say the time between payments with --every, for example --every 30d.",
        );
      if (o.payments === undefined)
        throw new UsageError("Say how many payments with --payments N.");
      if ((o.first === undefined) === (o["first-in"] === undefined)) {
        throw new UsageError(
          "Give exactly one of --first DATE and --first-in TIME: when the first payment is due.",
        );
      }
      if (o["ends-days"] !== undefined && o["ends-ledger"] !== undefined) {
        throw new UsageError("Give only one of --ends-days and --ends-ledger.");
      }
      const decimals = await readContractDecimals(
        ctx.rpc(),
        ctx.network,
        TESTNET_READ_SOURCE,
        token,
      );
      if (decimals === undefined) {
        throw new UsageError(
          "The token did not report its decimals, so the amount cannot be written.",
        );
      }
      const closeTime = run.state.closeTime;
      if (closeTime === undefined) {
        throw new UsageError(
          "The network's clock was not read, so the first payment's time cannot be set. Try again.",
        );
      }
      const firstDue =
        o.first !== undefined
          ? parseUtcTime(o.first as string, "--first")
          : BigInt(closeTime) + parseDuration(o["first-in"] as string, "--first-in");
      const policy = await policyOf(ctx, o.policy as string | undefined);
      const validUntil =
        o["ends-ledger"] !== undefined
          ? (o["ends-ledger"] as number)
          : o["ends-days"] !== undefined
            ? run.state.ledger + Math.round((o["ends-days"] as number) * 17_280)
            : null;
      return [
        {
          kind: "add-order",
          ruleId: NEW_RULE_ID,
          token,
          policy,
          name: (o.name as string | undefined) ?? defaultOrderName(to),
          terms: {
            payee: to,
            amount: parseAmount(o.amount as string, decimals),
            periodSeconds: parseDuration(o.every as string, "--every"),
            payments: o.payments as number,
            firstDue,
          },
          validUntil,
        },
      ];
    });
  },
};

export const orderList: Command = {
  name: "order list",
  summary: "List a treasury's standing orders: each one's terms, payments left and next due time",
  usage: "carried order list <treasury> [--json]",
  description:
    "Reads every rule of the treasury and, for each standing order of the pinned policy, what the policy itself reports: the token, the payee, the amount, the period, the payments made and left, and when the next one is due, against the network's clock (waiting, due, overdue or finished). It also prints what the treasury can pay out without anyone signing for each payment. Nothing is sent.",
  positionals: TREASURY,
  options: {},
  examples: ["carried order list CABC..."],
  run: async (args, ctx) => {
    const treasury = treasuryOf(ctx, args.positionals[0]);
    const rules = await readAccountRules(
      ctx.rpc(),
      ctx.network,
      TESTNET_POLICIES,
      treasury,
      TESTNET_READ_SOURCE,
    );
    const latest = await ctx.rpc().getLatestLedger();
    const closeTime = Number(latest.closeTime);
    const orders = ordersOf(rules);
    const units = await unitsOf(
      ctx,
      orders.map((x) => x.order.token),
    );
    const amount =
      (token: string) =>
      (n: bigint): string =>
        formatUnits(n, units[token] ?? {});
    const rows = orders.map(({ rule, order }) => ({
      rule: rule.id,
      name: rule.name,
      status: statusOf(order, closeTime),
      text: stateText(order, amount(order.token)),
      order,
      ends: rule.validUntil,
    }));
    const human =
      rows.length === 0
        ? `${treasury} has no standing orders.`
        : [
            `${rows.length} standing order${rows.length === 1 ? "" : "s"} of ${treasury}, at the network's time ${dateText(BigInt(closeTime))}:`,
            "",
            ...rows.map(
              (r) =>
                `Rule ${r.rule} "${r.name}": ${WORDS[r.status]}\n  token ${r.order.token}\n  ${r.text}${r.ends === null ? "" : `\n  the rule ends at ledger ${r.ends}`}`,
            ),
            "",
            "Anyone may send a due payment with carried order trigger; nobody's approval is asked for it. Governance cancels an order with carried order cancel.",
          ].join("\n");
    emit(ctx, plain(human, { keep: "\n " }), {
      treasury,
      closeTime,
      orders: rows.map((r) => ({
        rule: r.rule,
        name: r.name,
        status: r.status,
        token: r.order.token,
        payee: r.order.payee,
        amount: r.order.amount.toString(),
        periodSeconds: r.order.periodSeconds.toString(),
        payments: r.order.payments,
        paymentsLeft: r.order.paymentsLeft,
        nextDue: r.order.nextDue.toString(),
        ruleEndsAtLedger: r.ends,
      })),
    });
    return 0;
  },
};

export const orderTrigger: Command = {
  name: "order trigger",
  summary: "Send a due payment of a standing order (anyone may; no signature is asked for it)",
  usage: "carried order trigger <treasury> --rule NAME_OR_ID (--key NAME [--yes] | --dry-run)",
  description:
    "Sends the order's next payment: a transaction from the key you give, which pays the fee, whose one operation is the order's transfer, authorized with no signature by the order's rule. It checks that the order is the pinned policy's, has payments left and is due; runs the payee check; restores archived entries the payment needs (it says what that cost); sends it through the one sender; and reports success only when the payee's balance rose by exactly the amount, the treasury's fell by it and the order's counters moved by one payment. The payment goes only to the order's payee, whoever sends it.",
  positionals: TREASURY,
  options: {
    ...RULE,
    "dry-run": {
      type: "boolean",
      help: "ask the network whether it would run the next payment now, with its own typed answer, and send nothing; no key is needed",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: ["carried order trigger CABC... --rule rent-acme --key alice"],
  run: async (args, ctx) => {
    const treasury = treasuryOf(ctx, args.positionals[0]);
    assertSigningAllowed(ctx.network);
    const token = args.options.rule as string | undefined;
    if (!token) throw new UsageError("Name the order's rule with --rule NAME_OR_ID.");
    const rules = await readAccountRules(
      ctx.rpc(),
      ctx.network,
      TESTNET_POLICIES,
      treasury,
      TESTNET_READ_SOURCE,
    );
    const rule = ruleByToken(rules, token);
    const held = ordersOf([rule])[0];
    if (!held)
      throw new UsageError(
        `Rule ${rule.id} ("${rule.name}") is not a standing order of the pinned policy.`,
      );
    const units = await unitsOf(ctx, [held.order.token]);
    const amount = (n: bigint): string => formatUnits(n, units[held.order.token] ?? {});
    const number = held.order.payments - held.order.paymentsLeft + 1;
    ctx.io.err(
      `${plain(
        `Rule ${rule.id} "${rule.name}": ${stateText(held.order, amount)}.\nThis sends payment ${number} of ${held.order.payments}: ${amount(held.order.amount)} of token ${held.order.token} to ${payeeWords(held.order.payee)}. Whoever sends it, it goes only there.`,
        { keep: "\n " },
      )}\n\n`,
    );
    if (args.options["dry-run"] === true) {
      const verdict = await simulateOrderPayment(
        {
          server: ctx.rpc(),
          network: ctx.network,
          payer: { publicKey: () => TESTNET_READ_SOURCE },
        },
        {
          account: treasury,
          token: held.order.token,
          payee: held.order.payee,
          amount: held.order.amount,
          ruleId: rule.id,
        },
      );
      const said = verdict.ok
        ? `The network would run payment ${number} of ${held.order.payments} of rule ${rule.id} now. Nothing was sent.`
        : `The network would refuse payment ${number} of rule ${rule.id}: ${verdict.error.split("\n")[0]}. Nothing was sent.`;
      emit(ctx, plain(said, { keep: " " }), {
        treasury,
        rule: rule.id,
        wouldRun: verdict.ok,
        ...(verdict.ok ? {} : { error: verdict.error }),
      });
      return verdict.ok ? 0 : 1;
    }
    await confirmAction(
      {
        verb: "send",
        token: `${treasury.slice(-6)}-${rule.id}-${number}`,
        governance: false,
        question: `Send payment ${number} of ${held.order.payments} of rule ${rule.id} now? You pay the network fee.`,
      },
      args.options,
      ctx.io,
    );
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    try {
      const result = await triggerOrder(
        {
          server: ctx.rpc(),
          network: ctx.network,
          payer: signer.keypair,
          source: TESTNET_READ_SOURCE,
          note: (line) => ctx.io.err(`${line}\n`),
          preflight: async (p) => {
            const line: PayeeLine = {
              line: 1,
              to: p.payee,
              amount: formatUnits(p.amount, { decimals: units[p.token]?.decimals ?? 7 }),
              asset: { kind: "contract", contract: p.token },
              units: p.amount,
            };
            const run = await preflightPayout(ctx, {
              kind: "smart",
              treasury,
              lines: [line],
              rule: p.ruleId,
            });
            return { text: run.text, blocked: run.report.failures > 0 };
          },
        },
        treasury,
        rule.id,
      );
      if (result.preflightText) ctx.io.err(`${result.preflightText}\n`);
      const said = plain(triggerLine(result, amount), { keep: " " });
      emit(ctx, said, {
        treasury,
        rule: rule.id,
        hash: result.hash,
        ledger: result.ledger,
        amount: result.payment.amount.toString(),
        payee: result.payment.payee,
        paymentsLeft: result.paymentsLeftAfter,
        nextDue: result.nextDueAfter.toString(),
        restored: result.restored,
      });
      return 0;
    } catch (e) {
      if (e instanceof OrderReconciliationFailed) {
        ctx.io.err(`${plain(e.message, { keep: " " })}\n`);
        return 1;
      }
      if (e instanceof OrderRefused) throw new UsageError(e.message);
      throw e;
    }
  },
};

export const orderCancel: Command = {
  name: "order cancel",
  summary: "Propose cancelling a standing order: governance removes its rule",
  usage: "carried order cancel <treasury> --rule NAME_OR_ID --key NAME",
  description: `Builds a governance proposal that removes the order's rule, which ends the order: the payments left are never sent. A payment already in a ledger that lands before the removal is a legitimate payment. The plan says how many payments are left and what they add up to. The policy has no pause and no owner: removing the rule is the only way to stop an order. ${NOTE}`,
  positionals: TREASURY,
  options: { ...RULE, ...COMMON },
  examples: ["carried order cancel CABC... --rule rent-acme --key alice"],
  run: (args, ctx) => {
    const token = args.options.rule as string | undefined;
    if (!token) throw new UsageError("Name the order's rule with --rule NAME_OR_ID.");
    return runGovern(ctx, args, "order-cancel", (run) => {
      const rule = ruleByToken(run.rules, token);
      if (!ordersOf([rule])[0]) {
        throw new UsageError(
          `Rule ${rule.id} ("${rule.name}") is not a standing order of the pinned policy: use carried govern remove-rule for other rules.`,
        );
      }
      return [{ kind: "remove-rule", ruleId: rule.id }];
    });
  },
};
