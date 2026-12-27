/**
 * The Node versions this product is built and tested on, and the one sentence that says so when it
 * is started on another. No imports: it runs before anything else is loaded, because a Node outside
 * the range can fail deep inside a library with a message nobody can read, or never finish.
 *
 * Tested: the whole test suite on Node 22 (22.24), Node 24 (24.23) and Node 26 (26.14). Node 22
 * needs 22.13 or newer (node:sqlite, which the pool uses, came without a flag then). Other versions,
 * odd ones included, are not claimed.
 */
export const NODE_RANGE = "^22.13.0 || ^24.0.0 || ^26.0.0";

/** The range in words, for a sentence. */
export const NODE_RANGE_TEXT = "Node 22.13 or newer in the 22 line, Node 24 or Node 26";

/** True when this Node version is one the product supports. */
export function nodeSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map((n) => Number.parseInt(n, 10));
  return major === 24 || major === 26 || (major === 22 && minor >= 13);
}

/** One sentence when this Node is outside the range, nothing when it is inside. */
export function unsupportedNode(version: string): string | undefined {
  if (nodeSupported(version)) return undefined;
  return `Motion Carried runs on ${NODE_RANGE_TEXT} (.nvmrc names 22), and this is Node ${version}: switch to one of those, check that \`node --version\` shows it, and run again.`;
}

/**
 * Say that sentence and exit with status 2 (the status of a refused command) when the running Node
 * is outside the range. The writing and the exit are the caller's, so this file stays free of
 * Node-only code and a test can watch it.
 */
export function refuseUnsupportedNode(
  version: string,
  write: (text: string) => void,
  exit: (code: number) => void,
): void {
  const problem = unsupportedNode(version);
  if (problem === undefined) return;
  write(`${problem}\n`);
  exit(2);
}
