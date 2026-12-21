import { useEffect, useRef, useState } from "react";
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

export type Loaded<T> = Settled<T> & { readonly stop: () => void };

/**
 * The one state machine of the pages: loading, then ready with the value or error with a sentence.
 * The load starts again when `key` changes, and an answer that comes after that is dropped.
 * `stop` ends a load the person no longer wants; the section then says so.
 */
export function useAsync<T>(key: string, load: (control: Control) => Promise<T>): Loaded<T> {
  const latest = useRef(load);
  latest.current = load;
  const stopper = useRef<() => void>(() => undefined);
  const [state, setState] = useState<Settled<T>>({ phase: "loading" });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the load is read through a ref; `key` is what names it.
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
    setState({ phase: "loading" });
    latest
      .current({
        signal: controller.signal,
        report: (progress) => settle({ phase: "loading", progress }),
      })
      .then(
        (value) => settle({ phase: "ready", value }),
        (e: unknown) => settle({ phase: "error", error: failureText(e) }),
      );
    return () => {
      current = false;
      controller.abort();
    };
  }, [key]);
  return { ...state, stop: () => stopper.current() };
}
