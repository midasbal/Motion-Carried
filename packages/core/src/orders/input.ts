// How a person writes the times and names of a standing order. One reader for the command line and
// the web app; every refusal is an `InputRefused` with the sentence the person reads.
import { InputRefused } from "../refused.js";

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
    throw new InputRefused(
      `${what}: "${text}" is not a length of time. Write a whole number and a unit: 90s, 45m, 12h, 30d or 2w.`,
    );
  }
  return BigInt(m[1] as string) * (UNITS[m[2] as string] as bigint);
}

/** "2027-01-03", "2027-01-03T09:00" or "2027-01-03T09:00:30", in UTC, as seconds since 1970. */
export function parseUtcTime(text: string, what: string): bigint {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim());
  if (!m) {
    throw new InputRefused(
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
    throw new InputRefused(`${what}: "${text}" is not a real date and time.`);
  }
  return BigInt(Math.floor(ms / 1000));
}

/** A due time as the text `--first` takes: UTC, to the second, so typing it back gives the same time. */
export const firstDateText = (seconds: bigint): string =>
  new Date(Number(seconds) * 1000).toISOString().slice(0, 19);

/** What to say when a plan code is asked for together with a first time counted from now. */
export const FIRST_IN_EXPECT =
  "--expect cannot be used with --first-in: a time counted from now is different on every run, so the plan's code would never match. Run again with --first and the date the plan printed.";

/** The rule name an order gets when none is given: "order" and the payee's first and last four characters. */
export const defaultOrderName = (payee: string): string =>
  `order-${payee.slice(0, 4)}${payee.slice(-4)}`;
