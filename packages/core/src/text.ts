import { StrKey } from "@stellar/stellar-sdk";

/**
 * Text that did not come from this program: a proposal label, a memo, a data entry name, a home
 * domain, a rule name, a feed title, an error from a server, a note in a book. Anyone who can
 * write one of these can put terminal control sequences or invisible direction overrides in it, so
 * every such string goes through plain() before it reaches a terminal or a page.
 */

/**
 * True for a character that must never reach a terminal or a page from outside text: C0 controls
 * (including tab, newline, carriage return and ESC), DEL, C1 controls, the line and paragraph
 * separators, and the invisible direction marks and overrides that reorder text.
 */
export function isControlCode(c: number): boolean {
  return (
    c < 0x20 ||
    (c >= 0x7f && c <= 0x9f) ||
    c === 0x061c ||
    c === 0x200e ||
    c === 0x200f ||
    c === 0x2028 ||
    c === 0x2029 ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069)
  );
}

/**
 * Every control character of a text changed to `fill` (a string, or a function of the code point).
 * Characters listed in `keep` stay. Anything else, such as a letter in any script, an emoji or a
 * zero-width joiner inside an emoji, is untouched.
 */
export function replaceControls(
  s: string,
  fill: string | ((codePoint: number) => string),
  keep = "",
): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    out +=
      isControlCode(c) && !keep.includes(ch) ? (typeof fill === "string" ? fill : fill(c)) : ch;
  }
  return out;
}

/** True when a text holds any character plain() would change. */
export function hasControls(s: string): boolean {
  for (const ch of s) if (isControlCode(ch.codePointAt(0) ?? 0)) return true;
  return false;
}

const hex = (c: number): string => c.toString(16).padStart(4, "0");

/**
 * The one filter at the render boundary. Each control character becomes a visible escape such as
 * `\u{1b}` or `\u{202e}`, so the reader sees that something was there and a control sequence can
 * not run. Newlines are changed too: one field is one line. A caller that prints a whole block of
 * its own lines passes `keep: "\n\t"`.
 *
 * With `json: true` the escape is the JSON one (`\u202e`), which a JSON parser turns back into the
 * original character: JSON output stays the exact data and still cannot carry a raw control.
 */
export function plain(s: string, opts: { keep?: string; json?: boolean } = {}): string {
  return replaceControls(
    s,
    (c) => (opts.json ? `\\u${hex(c)}` : `\\u{${c.toString(16)}}`),
    opts.keep,
  );
}

/**
 * A Stellar secret seed anywhere in a short text such as one command-line argument, even glued
 * to other characters: S followed by 55 base32 characters. Use this for a person's typing, where a
 * miss is worse than a false alarm.
 */
export const SECRET_SEED_PATTERN = /S[A-Z2-7]{55}/;

export const looksLikeSecretSeed = (s: string): boolean => SECRET_SEED_PATTERN.test(s);

/**
 * A real secret seed anywhere in a long text such as a proposal: every window of 56 characters
 * that fits the pattern is also checked against the key's own checksum. The bare pattern is not
 * enough there: base64 of an XDR transaction holds runs such as `SAAAAAAAAAAFAAAA...` that fit it
 * (observed on an ordinary setOptions proposal), and a checksum makes a chance match about one in
 * sixty-five thousand.
 */
export function containsSecretSeed(s: string): boolean {
  for (const m of s.matchAll(/(?=(S[A-Z2-7]{55}))/g)) {
    if (m[1] !== undefined && StrKey.isValidEd25519SecretSeed(m[1])) return true;
  }
  return false;
}
