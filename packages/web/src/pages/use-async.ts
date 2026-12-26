import { useEffect, useRef, useState } from "react";
import { withDeadline } from "../data/deadline.js";
import { failureText } from "../data/text.js";
import { ReadStopped } from "../data/treasury.js";

export interface Control {
  readonly signal: AbortSignal;
  /** Say how far a long read has got. */
  readonly report: (text: string) => void;
}

export type Settled<T> =
  | { readonly phase: "loading"; readonly progress?: string }
  | { readonly phase: "ready"; readonly value: T }
  | { readonly phase: "error"; readonly error: string };

export type Loaded<T> = Settled<T> & {
  readonly stop: () => void;
  /** Read again without going back to loading: what is shown stays until the new answer arrives. */
  readonly reload: () => void;
  /** Read again from the start: the section goes back to loading, as after a failure. */
  readonly retry: () => void;
};

/**
 * The one state machine of the pages: loading, then ready with the value or error with a sentence.
 * The load starts again when `key` changes, and an answer that comes after that is dropped.
 * `stop` ends a load the person no longer wants; the section then says so. A load that gives no
 * answer and reports no progress for the shared time limit is abandoned, and the section says
 * that `what` did not answer.
 */
export function useAsync<T>(
  key: string,
  load: (control: Control) => Promise<T>,
  what = "the chain or the pool",
): Loaded<T> {
  const latest = useRef(load);
  latest.current = load;
  const stopper = useRef<() => void>(() => undefined);
  const [state, setState] = useState<Settled<T>>({ phase: "loading" });
  const [round, setRound] = useState(0);
  const quiet = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the load is read through a ref; `key` and `round` are what name it.
  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    const settle = (next: Settled<T>): void => {
      if (current) setState(next);
    };
    stopper.current = () => {
      settle({ phase: "error", error: new ReadStopped().message });
      current = false;
      controller.abort();
    };
    if (!quiet.current) setState({ phase: "loading" });
    quiet.current = false;
    withDeadline(what, (alive) =>
      latest.current({
        signal: controller.signal,
        report: (progress) => {
          alive();
          settle({ phase: "loading", progress });
        },
      }),
    ).then(
      (value) => settle({ phase: "ready", value }),
      (e: unknown) => settle({ phase: "error", error: failureText(e) }),
    );
    return () => {
      current = false;
      controller.abort();
    };
  }, [key, round]);
  return {
    ...state,
    stop: () => stopper.current(),
    reload: () => {
      quiet.current = true;
      setRound((r) => r + 1);
    },
    retry: () => {
      quiet.current = false;
      setRound((r) => r + 1);
    },
  };
}
