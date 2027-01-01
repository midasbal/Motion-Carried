import { type ChangeEvent, type InputHTMLAttributes, type ReactNode, useId } from "react";
import "./button.css";
import "./field.css";

/**
 * Field (field.css): `TextField`, a label over a text field, with anything under it (`after`); and
 * `FileField`, a label over the kit's line button that chooses a file and the chosen file's name.
 */

export function TextField({
  label,
  after,
  className,
  small = false,
  ...input
}: InputHTMLAttributes<HTMLInputElement> & {
  readonly label: ReactNode;
  readonly after?: ReactNode;
  readonly small?: boolean;
}) {
  const id = useId();
  return (
    <div className={className ? `kf ${className}` : "kf"}>
      <label htmlFor={input.id ?? id} className="kf-label">
        {label}
      </label>
      <input
        id={input.id ?? id}
        type="text"
        autoComplete="off"
        spellCheck={false}
        className="kf-input"
        data-size={small ? "s" : undefined}
        {...input}
      />
      {after}
    </div>
  );
}

export function FileField({
  label,
  name,
  accept,
  chosen,
  onChange,
}: {
  readonly label: ReactNode;
  readonly name: string;
  readonly accept: string;
  /** The chosen file's name, or "" before one is chosen. */
  readonly chosen: string;
  readonly onChange: (e: ChangeEvent<HTMLInputElement>) => void;
}) {
  const id = useId();
  return (
    <div className="kf">
      <span className="kf-label" id={`${id}-label`}>
        {label}
      </span>
      <div className="kf-pick">
        <input
          id={`${id}-file`}
          name={name}
          type="file"
          accept={accept}
          className="kf-file-input"
          aria-labelledby={`${id}-label`}
          onChange={onChange}
        />
        <label htmlFor={`${id}-file`} className="kb" data-press="line" data-size="s">
          Choose a file
        </label>
        <span className="kf-chosen">{chosen === "" ? "No file chosen" : chosen}</span>
      </div>
    </div>
  );
}
