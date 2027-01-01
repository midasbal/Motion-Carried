import type { ReactNode } from "react";
import "./key-value.css";

/**
 * KeyValue (key-value.css): facts as a list of names and values: "Pays", "Amount", "Approvals".
 * Two columns when there is room, the name above the value on a phone.
 */
export function KeyValue({
  items,
  testId,
}: {
  readonly items: readonly { readonly key: string; readonly value: ReactNode }[];
  readonly testId?: string;
}) {
  return (
    <dl className="kv" data-testid={testId}>
      {items.map((i) => (
        <div className="kv-row" key={i.key}>
          <dt className="kv-k">{i.key}</dt>
          <dd className="kv-v">{i.value}</dd>
        </div>
      ))}
    </dl>
  );
}
