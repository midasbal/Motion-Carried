/**
 * What the web app's proposal page and `carried verify --full` must print alike. Both are the same
 * core function, so the check compares them as text: the block from the line that names the
 * proposal to the closing rule, without the independent Rust check, which the browser cannot run.
 */

const RULE = "-".repeat(72);

/** The decode block of a proposal screen, from its `Proposal ID` line to the closing rule. */
export function decodeBlock(screen: string): string {
  const lines = screen.split("\n");
  const start = lines.findIndex((l) => /^Proposal [0-9a-f]{64}$/.test(l));
  const end = lines.lastIndexOf(RULE);
  if (start < 0 || end < start) throw new Error("no proposal block in this text");
  const block = lines.slice(start, end + 1);
  const independent = block.findIndex((l) => l.startsWith("Independent check"));
  if (independent < 0) return block.join("\n");
  // The independent check follows an empty line and runs up to the closing rule.
  return [...block.slice(0, independent - 1), RULE].join("\n");
}

export interface KeyLines {
  /** Every account or contract address, in full. */
  readonly addresses: readonly string[];
  /** The "AMOUNT ASSET" part of every payment line, whether it reads "Send 1 XLM to" or "1. 1 XLM to". */
  readonly amounts: readonly string[];
  readonly fingerprints: readonly string[];
  readonly warnings: readonly string[];
}

/** The lines a signer must read, picked out of a decode block. */
export function keyLines(block: string): KeyLines {
  const lines = block.split("\n").map((l) => l.trim());
  const unique = (xs: readonly string[]): string[] => [...new Set(xs)];
  return {
    addresses: unique(block.match(/\b[GC][A-Z2-7]{55}\b/g) ?? []),
    amounts: lines.flatMap(
      (l) => l.match(/^(?:\d+\. )?(?:Send (?:exactly )?)?([\d.,]+ \S+) to /)?.slice(1, 2) ?? [],
    ),
    fingerprints: lines.filter((l) => l.startsWith("Fingerprint to compare on another device:")),
    warnings: lines.filter((l) => /^(CRITICAL|warning): /.test(l)),
  };
}

/** The key lines of `expected` that `shown` lacks, by kind: empty when the browser shows them all. */
export function missingKeyLines(expected: KeyLines, shown: string): string[] {
  const out: string[] = [];
  for (const kind of ["addresses", "amounts", "fingerprints", "warnings"] as const)
    for (const line of expected[kind]) if (!shown.includes(line)) out.push(`${kind}: ${line}`);
  return out;
}

/** The first line where two texts differ, named with both versions; undefined when they are equal. */
export function firstDifference(cli: string, browser: string): string | undefined {
  if (cli === browser) return undefined;
  const a = cli.split("\n");
  const b = browser.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if (a[i] !== b[i])
      return `line ${i + 1}: the command line prints ${JSON.stringify(a[i] ?? "(nothing)")} and the page ${JSON.stringify(b[i] ?? "(nothing)")}`;
  return undefined;
}
