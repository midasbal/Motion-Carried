/**
 * The kit's pure rules, apart from any stylesheet so the tests read them directly: how an amount is
 * written and checked, how an address is checked and shortened, and which stage a proposal is at.
 * The parts that show them (Amount, AmountField, AddressField, ShortId, Lifecycle) take them from here.
 */

/** The chain's integer amount (seven decimals) as decimal text, exact, without trailing zeros. */
export function fromStroops(stroops: string | bigint): string {
  const n = BigInt(stroops);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac === "" ? "" : `.${frac}`}`;
}

/** Decimal text grouped in thousands with commas, the decimals left as they are. */
export function grouped(text: string): string {
  const [whole = "", frac] = text.replace(/^-/, "").split(".");
  const g = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac === undefined ? g : `${g}.${frac}`;
}

/** Stellar amounts carry at most seven decimals. */
const AMOUNT = /^(?:0|[1-9]\d{0,14})(?:\.\d{1,7})?$/;

/** What is wrong with a typed amount, as the sentence to show, or undefined when it is well formed. */
export function amountProblem(text: string): string | undefined {
  const t = text.trim().replaceAll(",", "");
  if (t === "") return "Write an amount.";
  if (!AMOUNT.test(t))
    return "Write the amount as a number, like 150 or 12.5, with at most 7 decimals.";
  if (/^0(?:\.0+)?$/.test(t)) return "The amount must be more than zero.";
  return undefined;
}

const SHAPES: Record<string, RegExp> = {
  G: /^G[A-Z2-7]{55}$/,
  C: /^C[A-Z2-7]{55}$/,
  M: /^M[A-Z2-7]{68}$/,
};

/** What is wrong with a typed address's shape (the page adds the checksum), or undefined. */
export function addressProblem(text: string, allow = "GCM"): string | undefined {
  const t = text.trim();
  if (t === "") return "Paste the address.";
  const first = t[0] ?? "";
  if (/[a-z]/.test(t) && SHAPES[first.toUpperCase()] !== undefined)
    return "An address is written in capital letters; paste it again as it was given.";
  const shape = SHAPES[first];
  if (shape === undefined || !allow.includes(first))
    return `An address here starts with ${[...allow].join(" or ")}.`;
  if (!shape.test(t))
    return "This is not a whole address: paste all of it, from the first character to the last.";
  return undefined;
}

/** A long id or address by its two ends. */
export function shortOf(value: string, head = 5, tail = 5): string {
  return value.length <= head + tail + 3
    ? value
    : `${value.slice(0, head)}...${value.slice(-tail)}`;
}

export type Stage = "proposed" | "approved" | "done" | "refused" | "expired" | "cancelled";

/** The pool's proposal status (and the code of its last step) as a stage of the How it works card. */
export function stageOf(status: string, lastCode?: string): Stage {
  switch (status) {
    case "draft":
    case "collecting":
      return "proposed";
    case "ready":
    case "executing":
      return "approved";
    case "executed":
    case "partially-executed":
      return "done";
    case "expired":
      return "expired";
    case "invalidated":
      return lastCode === "cancelled" ? "cancelled" : "refused";
    default:
      return "proposed";
  }
}
