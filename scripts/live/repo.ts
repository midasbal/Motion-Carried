import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The repository's root for a module that sits three directories below it (scripts/dist/live).
 * A file URL is decoded with fileURLToPath: its `.pathname` keeps percent escapes ("a%20b") and a
 * drive-letter slash, so a clone under a folder with a space or an accented letter would point
 * nowhere.
 */
export const rootOf = (moduleUrl: string | URL): string =>
  resolve(fileURLToPath(new URL("../../..", moduleUrl)));

export const repoRoot = rootOf(import.meta.url);

/** A path inside the repository. */
export const repoPath = (...parts: string[]): string => join(repoRoot, ...parts);

/** The `carried` program's entry file and the pool's, as the live checks start them. */
export const cliMain = repoPath("packages", "cli", "dist", "main.js");
export const poolMain = repoPath("packages", "pool", "dist", "cli.js");

/** Where the independent Rust digest check is built, when it is. */
export const digestCheckBinary = repoPath("contracts", "target", "release", "digest-check");

export const contractsDir = repoPath("contracts");
