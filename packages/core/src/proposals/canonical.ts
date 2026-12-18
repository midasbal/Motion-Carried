import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";

type Json =
  null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json | undefined };

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit (the order of RFC 8785), no whitespace, integers only,
 * undefined fields left out. Two clients holding the same data produce the same text,
 * which is what makes an id computed from it agree everywhere.
 */
export function canonicalJson(value: unknown): string {
  return encode(value as Json);
}

function encode(v: Json | undefined): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(v)) {
        throw new Error("Canonical form allows whole numbers only; carry other values as text");
      }
      return String(v);
    case "string":
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v))
        return `[${(v as readonly Json[]).map((x) => encode(x ?? null)).join(",")}]`;
      const obj = v as { readonly [k: string]: Json | undefined };
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(obj[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`A ${typeof v} cannot be part of a canonical value`);
  }
}

/** Hex SHA-256 of the canonical form of a value. */
export function canonicalHash(value: unknown): string {
  return toHex(sha256(utf8(canonicalJson(value))));
}
