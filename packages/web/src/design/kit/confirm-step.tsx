import { type ReactNode, useId } from "react";
import { KeyValue } from "./key-value.js";
import "./confirm-step.css";

/**
 * ConfirmStep (confirm-step.css): the last look before an action that signs, sends or spends. It says
 * what the action asks for, in the product's four plain kinds (reads only, asks your passkey to
 * approve, sends to Stellar, asks the faucet for free test coins), whether it can be undone, the
 * facts of what will happen, and then, when the action is serious, asks for the plan's code to be
 * typed. The one button that carries it out comes last and says what it asks for.
 */

export type Ask = "read" | "passkey" | "chain" | "faucet";

export const ASK_WORDS: Record<Ask, string> = {
  read: "Reads only",
  passkey: "Asks your passkey to approve",
  chain: "Sends to Stellar",
  faucet: "Asks the faucet for free test coins",
};

export function Asks({ asks }: { readonly asks: readonly Ask[] }) {
  return (
    <ul className="cs-asks" aria-label="What this asks for">
      {asks.map((a) => (
        <li key={a} className="cs-ask" data-ask={a}>
          {ASK_WORDS[a]}
        </li>
      ))}
    </ul>
  );
}

export function ConfirmStep({
  title,
  asks,
  undo,
  facts,
  code,
  action,
  testId,
  children,
}: {
  /** What will be done, as a sentence: "Approve this payout of 1.2345678 XLM". */
  readonly title: ReactNode;
  readonly asks: readonly Ask[];
  /** Whether and how it can be undone, in a sentence. */
  readonly undo: ReactNode;
  readonly facts?: readonly { readonly key: string; readonly value: ReactNode }[];
  /** The code to type, with what was typed so far and how to change it. */
  readonly code?: {
    readonly value: string;
    readonly typed: string;
    readonly onType: (typed: string) => void;
  };
  readonly action: ReactNode;
  readonly testId?: string;
  readonly children?: ReactNode;
}) {
  const id = useId();
  return (
    <section className="cs" aria-labelledby={`${id}-t`} data-testid={testId}>
      <h3 className="cs-title" id={`${id}-t`}>
        {title}
      </h3>
      <Asks asks={asks} />
      <p className="cs-undo">{undo}</p>
      {facts !== undefined && <KeyValue items={facts} />}
      {children}
      {code !== undefined && (
        <div className="cs-code">
          <label htmlFor={`${id}-c`} className="cs-code-label">
            Type <code>{code.value}</code> to confirm
          </label>
          <input
            id={`${id}-c`}
            className="cs-code-input"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={code.typed}
            onChange={(e) => code.onType(e.target.value)}
            aria-invalid={
              code.typed !== "" && !code.value.startsWith(code.typed.trim()) ? "true" : undefined
            }
          />
        </div>
      )}
      <div className="cs-act">{action}</div>
    </section>
  );
}
