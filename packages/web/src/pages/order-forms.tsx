import { short } from "@motion-carried/core";
import { useState } from "react";
import type { AppEnv } from "../data/env.js";
import type { GovernChange } from "../data/govern.js";
import {
  isReferenceTreasury,
  REFERENCE_PAYEE,
  SUGGESTED_AMOUNT,
  SUGGESTED_LABEL,
} from "../data/reference.js";
import { GovernPanel } from "./govern-panel.js";
import { ExampleOff } from "./parts.js";

/** A text field of a form, with its label above the control. */
function Field({
  label,
  name,
  value,
  set,
  hint,
}: {
  label: string;
  name: string;
  value: string;
  set: (v: string) => void;
  hint?: string;
}) {
  return (
    <p>
      <label>
        {label}
        {hint ? ` (${hint})` : ""}{" "}
        <input
          name={name}
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => set(e.target.value)}
        />
      </label>
    </p>
  );
}

/** The form that proposes a standing order. The order is composed, checked and drafted by core; this only states what was typed. */
export function NewOrderForm({ app, address }: { app: AppEnv; address: string }) {
  const [token, setToken] = useState("native");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [every, setEvery] = useState("");
  const [payments, setPayments] = useState("");
  const [firstKind, setFirstKind] = useState<"date" | "in">("date");
  const [first, setFirst] = useState("");
  const [name, setName] = useState("");
  const count = Number(payments);
  const complete =
    to.trim() !== "" &&
    amount.trim() !== "" &&
    every.trim() !== "" &&
    first.trim() !== "" &&
    Number.isInteger(count) &&
    count > 0;
  const change: GovernChange | undefined = complete
    ? {
        kind: "order-create",
        order: {
          token: token.trim() === "" ? "native" : token.trim(),
          to: to.trim(),
          amount: amount.trim(),
          every: every.trim(),
          payments: count,
          ...(firstKind === "date" ? { first: first.trim() } : { firstIn: first.trim() }),
          ...(name.trim() === "" ? {} : { name: name.trim() }),
        },
      }
    : undefined;
  const problem =
    payments.trim() !== "" && !(Number.isInteger(count) && count > 0)
      ? "Write the number of payments as a whole number above zero."
      : undefined;
  return (
    <div data-testid="order-form">
      <p>
        A standing order is one exact payment, repeated: one token, one payee, one amount. The
        signers approve it once; from its first due time anyone may send each payment, and the
        contract pays only that payee and that amount. A new order pays nothing until the treasury's
        governance approves and executes the proposal this form drafts.
      </p>
      <Field
        label="Token"
        name="order-token"
        value={token}
        set={setToken}
        hint="native, or a token contract's C address"
      />
      <Field label="Payee" name="order-payee" value={to} set={setTo} hint="a G, C or M address" />
      <p>
        <button
          type="button"
          data-testid="order-suggest"
          onClick={() => {
            setToken("native");
            setTo(REFERENCE_PAYEE);
            setAmount(SUGGESTED_AMOUNT);
            setName(SUGGESTED_LABEL);
          }}
        >
          Suggest a first payment
        </button>{" "}
        <small>
          {short(REFERENCE_PAYEE)}, {SUGGESTED_AMOUNT} XLM, named "{SUGGESTED_LABEL}": the payee of
          the reference payout (an existing test network account). Replace any part of it.
        </small>
      </p>
      <Field
        label="Amount of each payment"
        name="order-amount"
        value={amount}
        set={setAmount}
        hint="whole units, 1500 or 12.5"
      />
      <Field
        label="Least time between two payments"
        name="order-every"
        value={every}
        set={setEvery}
        hint="90s, 45m, 12h, 30d or 2w"
      />
      <Field
        label="Number of payments"
        name="order-payments"
        value={payments}
        set={setPayments}
        hint="1 to 1000"
      />
      <p>
        <label>
          The first payment is due{" "}
          <select
            name="order-first-kind"
            value={firstKind}
            onChange={(e) => setFirstKind(e.target.value as "date" | "in")}
          >
            <option value="date">on a date, in UTC (2027-01-03T09:00)</option>
            <option value="in">a length of time from now (7d)</option>
          </select>
        </label>{" "}
        <label>
          <input
            name="order-first"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={first}
            onChange={(e) => setFirst(e.target.value)}
          />
        </label>
      </p>
      <Field
        label="Name of the order's rule (optional)"
        name="order-name"
        value={name}
        set={setName}
        hint="at most 20 bytes"
      />
      <GovernPanel app={app} address={address} change={change} problem={problem} />
    </div>
  );
}

/** The button under a listed order that drafts the removal of its rule, and the panel that drafts it. */
export function CancelOrder({
  app,
  address,
  rule,
}: {
  app: AppEnv;
  address: string;
  rule: number;
}) {
  const [open, setOpen] = useState(false);
  if (isReferenceTreasury(address)) {
    return (
      <div data-testid={`order-cancel-${rule}`}>
        <p>
          <ExampleOff testid="order-cancel" label="Propose cancelling this order" />
        </p>
      </div>
    );
  }
  return (
    <div data-testid={`order-cancel-${rule}`}>
      {!open ? (
        <p>
          <button type="button" data-testid="order-cancel" onClick={() => setOpen(true)}>
            Propose cancelling this order
          </button>
        </p>
      ) : (
        <GovernPanel
          app={app}
          address={address}
          change={{ kind: "order-cancel", rule }}
          intro="Cancelling removes this order's rule, so the payments left are never sent. A payment already in a ledger that lands before the removal is a legitimate payment. Nothing is cancelled until the signers approve and execute the proposal."
        />
      )}
    </div>
  );
}
