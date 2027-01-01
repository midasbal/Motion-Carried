import "./placeholder.css";

/**
 * Placeholder (placeholder.css): the shape of what is being read, while it is read, so the page does
 * not jump when it arrives. It says what is being read, for everyone, in words ("Reading the
 * treasury's proposals from the pool"); the bars are only its shape.
 */
export function Placeholder({
  label,
  lines = 3,
  testId,
}: {
  /** What is being read and from where. */
  readonly label: string;
  readonly lines?: number;
  readonly testId?: string;
}) {
  return (
    <div className="ph" role="status" aria-busy="true" data-testid={testId}>
      <p className="ph-label">{label}</p>
      {Array.from({ length: lines }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the bars are a shape and have no identity
        <i key={i} className="ph-bar" aria-hidden="true" />
      ))}
    </div>
  );
}
