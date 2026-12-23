import type { Size } from "./plan.js";

/**
 * The accounts a live script takes with `funded()`, counted by reading it: a call in a function
 * counts once for every place that function is called from, and a call inside a loop (or in a
 * function called from one) is reported, since how often it runs cannot be read. The tests that
 * keep the plans equal to what the scripts take use this.
 */
export interface FundedCount {
  readonly counted: Record<Size, number>;
  /** Calls whose number of runs the text does not settle: they sit inside a loop. */
  readonly unsettled: readonly string[];
}

const CALL = /\bfunded\(\s*(?:"(small|standard|medium|large|creator)")?\s*\)/g;
const LOOP = /\b(?:for|while)\s*\(|\.(?:map|forEach|flatMap|reduce)\(|\bArray\.from\(/;
const FUNCTION =
  /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)|^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]+)?=>/;
const indentOf = (line: string): number => line.length - line.trimStart().length;
const isComment = (line: string): boolean => /^\s*(?:\/\/|\/?\*)/.test(line);

/** The line a signature written over several lines began on, given the line that closes it. */
function signatureStart(lines: readonly string[], closing: number): string {
  let k = closing - 1;
  while (k > 0 && indentOf(lines[k] as string) > indentOf(lines[closing] as string)) k--;
  return lines[k] as string;
}

/** The lines that enclose line `at`, innermost first, by indentation. */
function enclosing(lines: readonly string[], at: number): string[] {
  const out: string[] = [];
  let level = indentOf(lines[at] as string);
  for (let j = at - 1; j >= 0 && level > 0; j--) {
    const line = lines[j] as string;
    if (line.trim() === "" || indentOf(line) >= level) continue;
    out.push(line.trimStart().startsWith(")") ? signatureStart(lines, j) : line);
    level = indentOf(line);
  }
  return out;
}

export function countFunded(source: string): FundedCount {
  const lines = source.split("\n");
  const counted: Record<Size, number> = { small: 0, standard: 0, medium: 0, large: 0, creator: 0 };
  const unsettled = new Set<string>();
  /** One entry for each call of the function, so two calls on one line count twice. */
  const sitesOf = (name: string): number[] =>
    lines.flatMap((l, i) =>
      isComment(l) || FUNCTION.test(l)
        ? []
        : Array.from(l.matchAll(new RegExp(`\\b${name}\\(`, "g")), () => i),
    );
  /** How many times the code on line `at` runs: once, or as often as the function around it is called. */
  const runs = (at: number, seen: ReadonlySet<string>): number => {
    for (const above of enclosing(lines, at)) {
      if (LOOP.test(above))
        unsettled.add(
          `line ${at + 1}, ${(lines[at] as string).trim()}, runs inside: ${above.trim()}`,
        );
      const match = FUNCTION.exec(above);
      const name = match?.[1] ?? match?.[2];
      if (name === undefined) continue;
      const sites = sitesOf(name);
      if (seen.has(name) || sites.length === 0) return 1;
      return sites.reduce((n, site) => n + runs(site, new Set([...seen, name])), 0);
    }
    return 1;
  };
  lines.forEach((line, i) => {
    if (isComment(line)) return;
    for (const m of line.matchAll(CALL)) counted[(m[1] ?? "small") as Size] += runs(i, new Set());
  });
  return { counted, unsettled: [...unsettled] };
}
