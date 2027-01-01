import type { ReactNode } from "react";
import "./field-note.css";

/**
 * Field notes (field-note.css): the lines under a field. `FieldHelp` says what to write and why;
 * `FieldError` says what is wrong and how to put it right, in the critical tone. Give each an id and
 * name it in the field's aria-describedby; an error also sets the field's aria-invalid.
 */

export function FieldHelp({
  id,
  children,
}: {
  readonly id?: string;
  readonly children: ReactNode;
}) {
  return (
    <p className="fn" id={id}>
      {children}
    </p>
  );
}

export function FieldError({
  id,
  children,
}: {
  readonly id?: string;
  readonly children: ReactNode;
}) {
  return (
    <p className="fn" data-tone="error" id={id} aria-live="polite">
      <i className="fn-mark" aria-hidden="true" />
      {children}
    </p>
  );
}
