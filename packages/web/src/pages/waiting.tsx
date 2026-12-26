import { useEffect, useState } from "react";
import { stillWaitingText } from "../data/text.js";

/** After this long a read or a slow step says that it is still waiting, and for what. */
export const STILL_WAITING_MS = 10_000;

/** Whole seconds waited once `active` has lasted past the threshold, else 0; counts on while it stays active. */
export function useWaited(active: boolean, afterMs: number = STILL_WAITING_MS): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!active) {
      setSeconds(0);
      return;
    }
    const started = Date.now();
    const tick = (): void => {
      const waited = Date.now() - started;
      setSeconds(waited >= afterMs ? Math.floor(waited / 1000) : 0);
    };
    const timer = setInterval(tick, 1000);
    const first = setTimeout(tick, afterMs);
    return () => {
      clearInterval(timer);
      clearTimeout(first);
    };
  }, [active, afterMs]);
  return seconds;
}

/** The line a slow read or step shows after ten seconds: what it waits for and that nothing was sent. */
export function StillWaiting({
  active,
  what,
  sends = false,
  onRetry,
}: {
  active: boolean;
  what: string;
  /** True for a step that sends something, so the line does not claim nothing was sent. */
  sends?: boolean;
  /** Asks the same step again while it waits. Never given to a step that sends. */
  onRetry?: () => void;
}) {
  const seconds = useWaited(active);
  if (!active || seconds === 0) return null;
  return (
    <p role="status" data-testid="still-waiting">
      {stillWaitingText(what, seconds, sends, onRetry !== undefined)}{" "}
      {onRetry && <Retry onRetry={onRetry} />}
    </p>
  );
}

/** The control a failed read or step offers: ask again. */
export function Retry({ onRetry, label = "Try again" }: { onRetry: () => void; label?: string }) {
  return (
    <button type="button" data-testid="retry" onClick={onRetry}>
      {label}
    </button>
  );
}
