import { Asset, StrKey } from "@stellar/stellar-sdk";
import { describeRecipient } from "../accounts/payout.js";
import { short } from "../format.js";
import { firstControl } from "../text.js";

/**
 * Payee lists: the strict reading of a CSV file or of command-line entries into payment lines.
 *
 * Nothing is guessed. An amount has plain decimal digits with at most seven places and is never
 * rounded; an address must be valid for the kind of treasury; every problem names its line.
 * The result keeps the line number of every payment so later checks can point at the same line.
 */

export type PayeeAsset =
  | { readonly kind: "native" }
  | { readonly kind: "issued"; readonly code: string; readonly issuer: string }
  | { readonly kind: "contract"; readonly contract: string };

export type PayeeMemo =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "id"; readonly value: string }
  | { readonly type: "hash"; readonly value: string };

export interface PayeeLine {
  /** Line number in the file (or the position of a command-line entry), counted from 1. */
  readonly line: number;
  /** The address as written: G, M, C or W. */
  readonly to: string;
  /**
   * Decimal text, exactly as the amount will be paid. It is read with the asset's own decimals:
   * seven for XLM and every classic asset, the token's own (read from the chain) for a token contract.
   */
  readonly amount: string;
  readonly asset: PayeeAsset;
  readonly memo?: PayeeMemo;
  /**
   * Exact base units, set only on a line made from a proposal that already exists (what its
   * transactions will move). Then `amount` is a rendering with seven places and the preflight reads
   * `units`, so a token that does not have seven decimals is judged by what it will really move.
   */
  readonly units?: bigint;
  /**
   * Set only on a line made from a proposal that already exists: true when its operation creates the
   * account (createAccount), false when it is a payment. Unset on a draft, where the preflight decides.
   */
  readonly creates?: boolean;
}

export interface LineProblem {
  readonly line: number;
  readonly message: string;
}

export interface ParsedPayees {
  readonly lines: readonly PayeeLine[];
  /** Any error means the list cannot be used. */
  readonly errors: readonly LineProblem[];
  /** Things to read, such as the same payee twice. */
  readonly warnings: readonly LineProblem[];
}

export interface ParseOptions {
  /** Which kind of treasury will pay: it decides which addresses and which columns are valid. */
  readonly kind: "classic" | "smart";
  /** Asset of a line that names none. Defaults to the native asset. */
  readonly defaultAsset?: PayeeAsset;
  /** How a line is called in messages: "Line" for a file, "Payee" for command-line entries. */
  readonly label?: string;
  /** The number of the first entry (command-line entries after a file continue the file's numbering). Default 1. */
  readonly firstLine?: number;
}

/** The most lines a payee file may have: a bigger list is a different job, and an unbounded read is a way to hang the tool. */
export const MAX_LIST_LINES = 10_000;
/** The largest payee file read, in bytes (about 250 bytes a line is already more than a line needs). */
export const MAX_LIST_BYTES = 2_500_000;

const AMOUNT = /^\d+(\.\d+)?$/;
const MAX_TEXT_MEMO_BYTES = 28;
const U64_MAX = (1n << 64n) - 1n;
/** The most a classic payment amount can hold, in base units: the network stores it as a signed 64 bit number. */
const I64_MAX = (1n << 63n) - 1n;

export const NATIVE: PayeeAsset = { kind: "native" };

/** The sentence a refused payee list is reported in, by the command line and the web page alike. */
export function payeeListProblemsText(errors: readonly string[]): string {
  return `${errors.length} problem${errors.length === 1 ? "" : "s"} in the payee list; nothing was checked against the chain:\n${errors.map((e) => `  ${e}`).join("\n")}`;
}

export function assetKey(a: PayeeAsset): string {
  if (a.kind === "native") return "XLM";
  return a.kind === "issued" ? `${a.code}:${a.issuer}` : a.contract;
}

export function assetLabel(a: PayeeAsset): string {
  if (a.kind === "native") return "XLM";
  if (a.kind === "issued") return `${a.code} (issuer ${short(a.issuer)})`;
  return `token ${short(a.contract)}`;
}

/** Read an asset: XLM (or native), CODE:ISSUER, or a token contract address (smart treasuries). */
export function parseAsset(text: string): PayeeAsset {
  const t = text.trim();
  if (t === "" || /^(xlm|native)$/i.test(t)) return NATIVE;
  if (StrKey.isValidContract(t)) return { kind: "contract", contract: t };
  const m = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/.exec(t);
  if (m && StrKey.isValidEd25519PublicKey(m[2] as string)) {
    return { kind: "issued", code: m[1] as string, issuer: m[2] as string };
  }
  throw new Error(
    `"${t}" is not an asset. Write XLM, CODE:ISSUER (the issuer is a G address) or a token contract address (C...).`,
  );
}

/** The Stellar Asset Contract address of a native or issued asset; a token contract is itself. */
export function tokenContractOf(a: PayeeAsset, networkPassphrase: string): string {
  if (a.kind === "contract") return a.contract;
  const asset = a.kind === "native" ? Asset.native() : new Asset(a.code, a.issuer);
  return asset.contractId(networkPassphrase);
}

/** The largest amount a Soroban token can hold: a signed 128 bit number of base units. */
const I128_MAX = 2n ** 127n - 1n;

/** Decimal text into base units. `decimals` is 7 for every classic asset and for XLM. */
export function parseAmount(text: string, decimals = 7): bigint {
  if (!AMOUNT.test(text)) {
    throw new Error(
      `"${text}" is not an amount. Use plain digits with a point for decimals, such as 12 or 12.5 (no commas, no sign, no exponent).`,
    );
  }
  const [whole = "0", frac = ""] = text.split(".");
  if (frac.length > decimals) {
    throw new Error(
      `"${text}" has ${frac.length} decimal places; at most ${decimals} are allowed and the amount is never rounded.`,
    );
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  if (units <= 0n) throw new Error(`"${text}" is not more than zero.`);
  if (units > I128_MAX) {
    throw new Error(
      `"${text}" is more than any token amount can be: at most ${formatAmount(I128_MAX, decimals)} with ${decimals} decimals. Nothing was changed.`,
    );
  }
  return units;
}

/** Base units back to decimal text, without trailing zeros. */
export function formatAmount(units: bigint, decimals = 7): string {
  const digits = units.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

/** A short description of the first hidden character in the text, or undefined when there is none. */
export function hiddenCharacter(text: string): string | undefined {
  const c = firstControl(text);
  return c === undefined ? undefined : `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Throws a plain error when text a person will read (a label, a name) holds a hidden or direction-changing character. */
export function assertPlainText(text: string, what: string): void {
  const h = hiddenCharacter(text);
  if (h)
    throw new Error(
      `${what} holds a hidden or control character (${h}), which can disguise what it says. Retype it as plain text.`,
    );
}

export function parseMemo(text: string): PayeeMemo {
  const t = text;
  const prefixed = /^(text|id|hash|return):(.*)$/s.exec(t);
  if (!prefixed) return checkText(t);
  const [, kind, value = ""] = prefixed;
  if (kind === "text") return checkText(value);
  if (kind === "id") {
    if (!/^\d+$/.test(value) || BigInt(value) > U64_MAX) {
      throw new Error(`"${value}" is not a memo id (a whole number from 0 to ${U64_MAX}).`);
    }
    return { type: "id", value };
  }
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`A ${kind} memo is 64 hexadecimal characters.`);
  }
  if (kind === "return")
    throw new Error("A return memo is not used for payouts; use hash: or text:.");
  return { type: "hash", value: value.toLowerCase() };
}

function checkText(value: string): PayeeMemo {
  const bytes = new TextEncoder().encode(value).length;
  if (bytes > MAX_TEXT_MEMO_BYTES) {
    throw new Error(
      `A text memo holds at most ${MAX_TEXT_MEMO_BYTES} bytes; this one has ${bytes}.`,
    );
  }
  const hidden = hiddenCharacter(value);
  if (hidden) {
    throw new Error(
      `A memo may not contain control, invisible or direction-override characters (found ${hidden}).`,
    );
  }
  return { type: "text", value };
}

export const memoKey = (m: PayeeMemo | undefined): string => (m ? `${m.type}:${m.value}` : "");

/**
 * Split one CSV record. Handles quotes with doubled quotes inside; no multi-line fields. Strict:
 * after a closing quote only a comma or the end may follow (`"abc"def` is an error, it is not read
 * as `abcdef`), and a field that starts with a quote must be closed.
 */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        const next = line[i];
        if (next !== undefined && next !== ",") {
          throw new Error(
            `Text after a closing quote ("${next}"): a quoted field must end at its closing quote, then a comma.`,
          );
        }
        continue;
      }
      cur += ch;
      i++;
      continue;
    }
    if (ch === '"' && cur.trim() === "") {
      quoted = true;
      cur = "";
      i++;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
      i++;
    } else {
      cur += ch;
      i++;
    }
  }
  if (quoted) throw new Error("A quoted field is not closed.");
  out.push(cur);
  return out;
}

const COLUMNS = ["address", "amount", "asset", "memo"] as const;
type Column = (typeof COLUMNS)[number];

interface Entry {
  readonly line: number;
  readonly text: string;
}

function readEntries(entries: readonly Entry[], opts: ParseOptions): ParsedPayees {
  const label = opts.label ?? "Line";
  const lines: PayeeLine[] = [];
  const errors: LineProblem[] = [];
  const warnings: LineProblem[] = [];
  const fail = (line: number, message: string): void => {
    errors.push({ line, message: `${label} ${line}: ${message}` });
  };
  let order: readonly Column[] = COLUMNS;
  let first = true;
  for (const entry of entries) {
    const raw = entry.text.replace(/\r$/, "");
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    let cells: string[];
    let rawCells: string[];
    try {
      rawCells = splitCsvLine(raw);
      // A memo is kept exactly as written (the spaces in it are part of it); every other cell is trimmed.
      cells = rawCells.map((c) => c.trim());
    } catch (e) {
      fail(entry.line, (e as Error).message);
      first = false;
      continue;
    }
    if (first) {
      first = false;
      const header = cells.map((c) => c.toLowerCase());
      if (header.includes("address") && header.includes("amount")) {
        const unknown = header.filter((h) => !(COLUMNS as readonly string[]).includes(h));
        if (unknown.length > 0) {
          fail(
            entry.line,
            `the header has a column "${unknown[0]}" that is not one of address, amount, asset, memo.`,
          );
        }
        if (new Set(header).size !== header.length)
          fail(entry.line, "the header repeats a column.");
        order = header as Column[];
        continue;
      }
    }
    if (cells.length > order.length) {
      fail(
        entry.line,
        `${cells.length} columns, but at most ${order.length} are expected (${order.join(", ")}). A comma inside a field needs the field in double quotes.`,
      );
      continue;
    }
    const cell = (c: Column): string => {
      const i = order.indexOf(c);
      return i < 0 ? "" : ((c === "memo" ? rawCells[i] : cells[i]) ?? "");
    };
    const hidden = cells
      .map((c, i) => hiddenCharacter(i === order.indexOf("memo") ? (rawCells[i] ?? "") : c))
      .find((h) => h);
    if (hidden) {
      fail(
        entry.line,
        `a cell holds a hidden or control character (${hidden}), which can disguise an address, an amount or a memo. Retype the line as plain text.`,
      );
      continue;
    }
    const to = cell("address");
    const amountText = cell("amount");
    if (to === "") {
      fail(entry.line, "there is no address.");
      continue;
    }
    let ok = true;
    try {
      const info = describeRecipient(to);
      if (opts.kind === "classic" && (info.kind === "contract" || info.kind === "muxed-contract")) {
        throw new Error(
          `${to} is a contract address; a classic payment can only go to a G or M address. Use a smart treasury to pay a contract.`,
        );
      }
    } catch (e) {
      const m = (e as Error).message;
      fail(
        entry.line,
        m.includes("is not a Stellar address")
          ? `"${to}" is not a valid ${opts.kind === "classic" ? "G or M" : "G, M or C"} address.`
          : m,
      );
      ok = false;
    }
    let amount = "";
    try {
      const units = parseAmount(amountText);
      if (opts.kind === "classic" && units > I64_MAX) {
        throw new Error(
          `"${amountText}" is more than one classic payment can carry (at most ${formatAmount(I64_MAX)}).`,
        );
      }
      amount = amountText.replace(/^0+(?=\d)/, "");
    } catch (e) {
      fail(entry.line, amountText === "" ? "there is no amount." : (e as Error).message);
      ok = false;
    }
    let asset: PayeeAsset = opts.defaultAsset ?? NATIVE;
    const assetText = cell("asset");
    if (assetText !== "") {
      try {
        asset = parseAsset(assetText);
        if (opts.kind === "classic" && asset.kind === "contract") {
          throw new Error(
            "a classic treasury pays assets (XLM or CODE:ISSUER), not token contracts.",
          );
        }
      } catch (e) {
        fail(entry.line, (e as Error).message);
        ok = false;
      }
    }
    let memo: PayeeMemo | undefined;
    const memoText = cell("memo");
    if (memoText !== "") {
      if (opts.kind === "smart") {
        fail(
          entry.line,
          "a smart payout has no memo. To label a payment for the receiver, use an M address.",
        );
        ok = false;
      } else {
        try {
          memo = parseMemo(memoText);
        } catch (e) {
          fail(entry.line, (e as Error).message);
          ok = false;
        }
      }
    }
    if (ok) lines.push({ line: entry.line, to, amount, asset, ...(memo ? { memo } : {}) });
  }
  if (lines.length === 0 && errors.length === 0) {
    errors.push({ line: 0, message: "The list has no payments." });
  }
  const firstAt = new Map<string, number>();
  for (const l of lines) {
    const key = `${l.to}|${assetKey(l.asset)}|${memoKey(l.memo)}`;
    const earlier = firstAt.get(key);
    if (earlier === undefined) firstAt.set(key, l.line);
    else {
      warnings.push({
        line: l.line,
        message: `${label} ${l.line}: the same address, asset and memo as ${label.toLowerCase()} ${earlier}. Check that this payee is not entered twice by mistake.`,
      });
    }
  }
  return { lines, errors, warnings };
}

/** Read a CSV file: `address,amount[,asset[,memo]]`, an optional header, `#` comments, blank lines ignored. */
export function parsePayeeCsv(text: string, opts: ParseOptions): ParsedPayees {
  const body = text.replace(/^\uFEFF/, "");
  const rows = body.split("\n");
  if (body.length > MAX_LIST_BYTES || rows.length > MAX_LIST_LINES) {
    return {
      lines: [],
      errors: [
        {
          line: 0,
          message: `The list has ${rows.length} lines (${body.length} characters). At most ${MAX_LIST_LINES} lines are read; split it into several payouts.`,
        },
      ],
      warnings: [],
    };
  }
  const entries = rows.map((t, i) => ({ line: (opts.firstLine ?? 1) + i, text: t }));
  return readEntries(entries, opts);
}

/**
 * Read command-line entries: `ADDRESS:AMOUNT` or the comma form `address,amount[,asset[,memo]]`
 * (quote the whole argument). Positions count from 1.
 */
export function parsePayeeArgs(args: readonly string[], opts: ParseOptions): ParsedPayees {
  const entries = args.map((a, i) => {
    const simple = /^([^,:\s]+):(\d[^,\s]*)$/.exec(a);
    return { line: (opts.firstLine ?? 1) + i, text: simple ? `${simple[1]},${simple[2]}` : a };
  });
  return readEntries(entries, { label: "Payee", ...opts });
}
