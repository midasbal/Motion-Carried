import { type InputHTMLAttributes, type ReactNode, useId } from "react";
import { FieldError, FieldHelp } from "./field-note.js";
import { addressProblem } from "./values.js";
import "./field.css";
import "./address-field.css";

/**
 * AddressField (address-field.css): a Stellar address, checked as it is typed. `addressProblem`
 * (values.ts) checks the shape (a G or C address is 56 characters, an M address 69, in A to Z and 2
 * to 7); the page passes `check` for the full check with its checksum. Once the address is well
 * formed, the field shows its first and last five characters apart, so a person compares them with
 * the address they were given, which is how an address is checked against a look-alike.
 */

export function AddressField({
  label,
  value,
  allow = "GCM",
  check,
  help,
  className,
  ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value"> & {
  readonly label: ReactNode;
  readonly value: string;
  /** The first letters an address here may start with. */
  readonly allow?: string;
  /** The full check (with the checksum): a sentence, or undefined when it holds. */
  readonly check?: (address: string) => string | undefined;
  readonly help?: ReactNode;
}) {
  const id = useId();
  const inputId = input.id ?? id;
  const t = value.trim();
  const problem = t === "" ? undefined : (addressProblem(t, allow) ?? check?.(t));
  const good = t !== "" && problem === undefined;
  const described = [
    help === undefined ? "" : `${inputId}-help`,
    problem ? `${inputId}-error` : "",
    good ? `${inputId}-ends` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={className ? `kf kd ${className}` : "kf kd"}>
      <label htmlFor={inputId} className="kf-label">
        {label}
      </label>
      <input
        id={inputId}
        type="text"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        className="kf-input kd-input"
        value={value}
        aria-invalid={problem ? "true" : undefined}
        aria-describedby={described || undefined}
        {...input}
      />
      {help !== undefined && <FieldHelp id={`${inputId}-help`}>{help}</FieldHelp>}
      {problem !== undefined && <FieldError id={`${inputId}-error`}>{problem}</FieldError>}
      {good && (
        <p className="kd-ends" id={`${inputId}-ends`}>
          Starts <b>{t.slice(0, 5)}</b>, ends <b>{t.slice(-5)}</b>: compare both with the address
          you were given.
        </p>
      )}
    </div>
  );
}
