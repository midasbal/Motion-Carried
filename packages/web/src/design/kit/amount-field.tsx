import { type InputHTMLAttributes, type ReactNode, useId } from "react";
import { FieldError, FieldHelp } from "./field-note.js";
import "./field.css";
import "./amount-field.css";

/**
 * AmountField (amount-field.css): a number with its unit, for a payout's amount or a limit. The
 * phone shows its number pad; the unit sits joined to the box on the right so the number is never
 * read without it. `amountProblem` (values.ts) is the one check of what was typed.
 */

export function AmountField({
  label,
  unit,
  help,
  error,
  className,
  ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  readonly label: ReactNode;
  /** The unit shown joined to the box: XLM, or a token's code. */
  readonly unit: string;
  readonly help?: ReactNode;
  readonly error?: ReactNode;
}) {
  const id = useId();
  const inputId = input.id ?? id;
  const described = [help === undefined ? "" : `${inputId}-help`, error ? `${inputId}-error` : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={className ? `kf ${className}` : "kf"}>
      <label htmlFor={inputId} className="kf-label">
        {label}
      </label>
      <div className="ka">
        <input
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          className="kf-input ka-input"
          aria-invalid={error ? "true" : undefined}
          aria-describedby={described || undefined}
          {...input}
        />
        <span className="ka-unit" aria-hidden="true">
          {unit}
        </span>
      </div>
      {help !== undefined && <FieldHelp id={`${inputId}-help`}>{help}</FieldHelp>}
      {error ? <FieldError id={`${inputId}-error`}>{error}</FieldError> : null}
    </div>
  );
}
