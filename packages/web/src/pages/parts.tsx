import type { ReactNode } from "react";
import type { Loaded } from "./use-async.js";

/** One block of a page that loads on its own: its heading, and its state in `data-state` for anyone who reads the page by machine. */
export function Section<T>({
  title,
  testid,
  load,
  children,
}: {
  title: string;
  testid: string;
  load: Loaded<T>;
  children: (value: T) => ReactNode;
}) {
  return (
    <section data-testid={testid} data-state={load.phase}>
      <h2>{title}</h2>
      {load.phase === "loading" && <p>Loading...{load.progress ? ` ${load.progress}` : ""}</p>}
      {load.phase === "error" && <p role="alert">{load.error}</p>}
      {load.phase === "ready" && children(load.value)}
    </section>
  );
}

/** Text that is laid out by the program (a screen of the command line) and must keep its lines. */
export function Screen({ testid, text }: { testid?: string; text: string }) {
  return <pre data-testid={testid}>{text}</pre>;
}

/** Lines for a list: the same line twice (two equal payments) must still have two different keys. */
export function keyed(lines: readonly string[]): { key: string; line: string }[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const n = (seen.get(line) ?? 0) + 1;
    seen.set(line, n);
    return { key: `${line}#${n}`, line };
  });
}
