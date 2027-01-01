import { type InputHTMLAttributes, type ReactNode, useId } from "react";
import "./choice.css";

/**
 * Choice (choice.css): `Checkbox`, one yes or no with its label beside it, and `RadioGroup`, one
 * choice among a few, under a legend. The whole row is the target (at least the tap height), each
 * option may carry a hint, and a disabled option says why in its hint.
 */

export function Checkbox({
  label,
  hint,
  className,
  ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
}) {
  const id = useId();
  const inputId = input.id ?? id;
  return (
    <div className={className ? `kc ${className}` : "kc"}>
      <input
        id={inputId}
        type="checkbox"
        className="kc-box"
        aria-describedby={hint === undefined ? undefined : `${inputId}-hint`}
        {...input}
      />
      <label htmlFor={inputId} className="kc-label">
        {label}
      </label>
      {hint !== undefined && (
        <p className="kc-hint" id={`${inputId}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

export interface RadioOption {
  readonly value: string;
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly disabled?: boolean;
}

export function RadioGroup({
  legend,
  name,
  value,
  options,
  onChange,
  disabled = false,
}: {
  readonly legend: ReactNode;
  readonly name: string;
  readonly value: string;
  readonly options: readonly RadioOption[];
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
}) {
  const id = useId();
  return (
    <fieldset className="kc-group" disabled={disabled}>
      <legend className="kc-legend">{legend}</legend>
      {options.map((o) => {
        const inputId = `${id}-${o.value}`;
        return (
          <div className="kc" key={o.value}>
            <input
              id={inputId}
              type="radio"
              name={name}
              value={o.value}
              className="kc-box"
              data-shape="round"
              checked={value === o.value}
              disabled={o.disabled}
              aria-describedby={o.hint === undefined ? undefined : `${inputId}-hint`}
              onChange={() => onChange(o.value)}
            />
            <label htmlFor={inputId} className="kc-label">
              {o.label}
            </label>
            {o.hint !== undefined && (
              <p className="kc-hint" id={`${inputId}-hint`}>
                {o.hint}
              </p>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}
