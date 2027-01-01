import { type ReactNode, type SelectHTMLAttributes, useId } from "react";
import "./field.css";
import "./select.css";

/**
 * Select (select.css): a label over the browser's own choice list, dressed as the kit's text field
 * with a drawn chevron, so the phone's native picker still opens. Options are plain words, never
 * internal values.
 */
export function Select({
  label,
  options,
  after,
  className,
  ...select
}: SelectHTMLAttributes<HTMLSelectElement> & {
  readonly label: ReactNode;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly after?: ReactNode;
}) {
  const id = useId();
  const selectId = select.id ?? id;
  return (
    <div className={className ? `kf ${className}` : "kf"}>
      <label htmlFor={selectId} className="kf-label">
        {label}
      </label>
      <div className="ks">
        <select id={selectId} className="kf-input ks-input" {...select}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <svg className="ks-chev" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
          <path d="M2.5 4.5 6 8l3.5-3.5" />
        </svg>
      </div>
      {after}
    </div>
  );
}
