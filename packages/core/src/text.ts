import { StrKey } from "@stellar/stellar-sdk";

/**
 * Text that did not come from this program: a proposal label, a memo, a data entry name, a home
 * domain, a rule name, a feed title, an error from a server, a note in a book. Anyone who can
 * write one of these can put terminal control sequences or invisible direction overrides in it, so
 * every such string goes through plain() before it reaches a terminal or a page.
 */

/**
 * Characters that must never reach a terminal or a page from outside text, or sit unseen in a
 * label, a name or a memo: C0 and C1 controls (tab, newline, ESC, DEL), the line and paragraph
 * separators, every format character (direction marks and overrides, zero width spaces, the
 * soft hyphen, word joiners, the byte order mark, the tag block that can spell out hidden
 * words), and the characters that draw nothing at all (the braille blank, the Hangul fillers,
 * the combining grapheme joiner, the Khmer inherent vowels, variation selectors).
 */
const HIDDEN_CATEGORY = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]$/u;

/** Characters that draw nothing and belong to no category above, as inclusive code point ranges. */
const HIDDEN_RANGES: readonly (readonly [number, number])[] = [
  [0x034f, 0x034f],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180d],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xffa0, 0xffa0],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];

const isHiddenCode = (ch: string): boolean => {
  const c = ch.codePointAt(0) ?? 0;
  return HIDDEN_CATEGORY.test(ch) || HIDDEN_RANGES.some(([lo, hi]) => c >= lo && c <= hi);
};

const PICTOGRAPH = /\p{Extended_Pictographic}/u;

/**
 * The joiner and the emoji presentation selector are hidden characters too, except where they
 * make an emoji: a joiner between two pictographs (a family, a profession) and a presentation
 * selector straight after one (a red heart, a keycap). Anywhere else they hide something.
 */
function inEmoji(chars: readonly string[], i: number): boolean {
  const before = chars[i - 1] ?? "";
  const after = chars[i + 1] ?? "";
  if (chars[i] === "\u200d") {
    return (PICTOGRAPH.test(before) || before === "\ufe0f") && PICTOGRAPH.test(after);
  }
  if (chars[i] === "\ufe0f")
    return PICTOGRAPH.test(before) || (/^[0-9#*]$/.test(before) && after === "\u20e3");
  return false;
}

function isHiddenAt(chars: readonly string[], i: number): boolean {
  const ch = chars[i] as string;
  return isHiddenCode(ch) && !inEmoji(chars, i);
}

/** The code point of the first character plain() would change, or undefined when there is none. */
export function firstControl(s: string): number | undefined {
  const chars = Array.from(s);
  const at = chars.findIndex((_, i) => isHiddenAt(chars, i));
  return at === -1 ? undefined : (chars[at] as string).codePointAt(0);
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
  const chars = Array.from(s);
  return chars
    .map((ch, i) =>
      isHiddenAt(chars, i) && !keep.includes(ch)
        ? typeof fill === "string"
          ? fill
          : fill(ch.codePointAt(0) ?? 0)
        : ch,
    )
    .join("");
}

/** True when a text holds any character plain() would change. */
export const hasControls = (s: string): boolean => firstControl(s) !== undefined;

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

/** The first line of an error's message, for a note that says why something could not be read. */
export const whyText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).split("\n")[0] as string;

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
