/** The paste path: exactly what is to be signed elsewhere, and where the signed result is pasted back. */
export function PasteArea({
  exportLabel,
  exportText,
  signedLabel,
  signed,
  setSigned,
  onSubmit,
  submitLabel = "Check and post",
  disabled,
}: {
  exportLabel: string;
  exportText: string;
  signedLabel: string;
  signed: string;
  setSigned: (text: string) => void;
  onSubmit: () => void;
  submitLabel?: string;
  disabled?: boolean;
}) {
  return (
    <div>
      <p>
        <label>
          {exportLabel}
          <br />
          <textarea
            data-testid="paste-export"
            readOnly
            rows={6}
            cols={100}
            spellCheck={false}
            value={exportText}
          />
        </label>
      </p>
      <p>
        <label>
          {signedLabel}
          <br />
          <textarea
            name="paste-signed"
            rows={6}
            cols={100}
            spellCheck={false}
            value={signed}
            onChange={(e) => setSigned(e.target.value)}
          />
        </label>
      </p>
      <p>
        <button type="button" data-testid="paste-submit" disabled={disabled} onClick={onSubmit}>
          {submitLabel}
        </button>
      </p>
    </div>
  );
}
