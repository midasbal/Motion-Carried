import { UsageError } from "./args.js";

const UNITS: Readonly<Record<string, bigint>> = {
  s: 1n,
  m: 60n,
  h: 3_600n,
  d: 86_400n,
  w: 604_800n,
};

/** "30d", "12h", "90m", "45s", "2w": a whole number and one unit, in seconds. */
export function parseDuration(text: string, what: string): bigint {
  const m = /^(\d+)([smhdw])$/.exec(text.trim());
  if (!m) {
    throw new UsageError(
      `${what}: "${text}" is not a length of time. Write a whole number and a unit: 90s, 45m, 12h, 30d or 2w.`,
    );
  }
  return BigInt(m[1] as string) * (UNITS[m[2] as string] as bigint);
}

/** "2027-01-03", "2027-01-03T09:00" or "2027-01-03T09:00:30", in UTC, as seconds since 1970. */
export function parseUtcTime(text: string, what: string): bigint {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim());
  if (!m) {
    throw new UsageError(
      `${what}: "${text}" is not a date and time in UTC. Write 2027-01-03 or 2027-01-03T09:00 (or with seconds, 2027-01-03T09:00:30).`,
    );
  }
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0", m[6] ?? "0"].map(
    Number,
  );
  const ms = Date.UTC(y as number, (mo as number) - 1, d as number, h, mi, s);
  const back = new Date(ms);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== (mo as number) - 1 ||
    back.getUTCDate() !== d ||
    (h as number) > 23 ||
    (mi as number) > 59
  ) {
    throw new UsageError(`${what}: "${text}" is not a real date and time.`);
  }
  return BigInt(Math.floor(ms / 1000));
}

/** The rule name an order gets when none is given: "order" and the payee's first and last four characters. */
export const defaultOrderName = (payee: string): string =>
  `order-${payee.slice(0, 4)}${payee.slice(-4)}`;
