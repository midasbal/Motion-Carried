import { normalizeOrigin } from "@motion-carried/core";
/** A setting that must be a whole number of at least `min`; a typo stops the start instead of removing a cap. */
export function wholeNumber(name: string, value: string, min: number): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isInteger(n) || n < min) {
    throw new Error(`${name} must be a whole number of at least ${min} (it is "${value}").`);
  }
  return n;
}

/** A whole-number setting, or `fallback` when it is not set. */
export const setting = (
  env: NodeJS.ProcessEnv,
  name: string,
  min: number,
  fallback: number,
): number => (env[name] === undefined ? fallback : wholeNumber(name, env[name], min));

/** A comma separated setting as a list without empty entries; undefined when it is not set. */
export const listOf = (value: string | undefined): string[] | undefined =>
  value === undefined
    ? undefined
    : value
        .split(",")
        .map((x) => x.trim())
        .filter((x) => x.length > 0);

/**
 * The pages a pool accepts writes and passkey approvals from, as the setting gives them: each one
 * as an origin (scheme, host and port), so a trailing slash cannot make an entry that never matches.
 * An entry that is not an origin stops the start with a sentence saying so.
 */
export const originsOf = (value: string | undefined): string[] | undefined =>
  listOf(value)?.map((x) => normalizeOrigin(x));

/** A database that is not on this machine means a hosted setup; a loopback one is a local check. */
export function remoteDatabase(url: string | undefined): boolean {
  if (url === undefined) return false;
  try {
    return !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return true;
  }
}
