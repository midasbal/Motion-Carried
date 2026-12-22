import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

/** Small, typed constructors for the ScVal shapes the OpenZeppelin account uses. */
export const sym = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
export const u32 = (n: number): xdr.ScVal => xdr.ScVal.scvU32(n);
export const bytes = (b: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(b);
export const address = (a: string): xdr.ScVal => new Address(a).toScVal();
export const vec = (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);
export const i128 = (n: bigint | number | string): xdr.ScVal =>
  nativeToScVal(BigInt(n), { type: "i128" });
export const xdrString = (s: string): xdr.ScVal => xdr.ScVal.scvString(s);
export const voidVal = (): xdr.ScVal => xdr.ScVal.scvVoid();

/** Raw bytes of the wrapper types the SDK uses for symbols, byte strings and ids. */
const rawBytes = (x: { bytes: Uint8Array } | { value: Uint8Array }): Uint8Array =>
  "bytes" in x ? x.bytes : x.value;

/**
 * Rank of each ScVal variant. The Soroban host orders values first by variant
 * (in the order of the XDR union) and then by content, and a map must be sorted
 * by that order or the host rejects it with `Error(Object, InvalidInput)`.
 */
const VARIANT_RANK: Readonly<Record<string, number>> = {
  scvBool: 0,
  scvVoid: 1,
  scvError: 2,
  scvU32: 3,
  scvI32: 4,
  scvU64: 5,
  scvI64: 6,
  scvTimepoint: 7,
  scvDuration: 8,
  scvU128: 9,
  scvI128: 10,
  scvU256: 11,
  scvI256: 12,
  scvBytes: 13,
  scvString: 14,
  scvSymbol: 15,
  scvVec: 16,
  scvMap: 17,
  scvAddress: 18,
};

const cmpNum = (a: number | bigint, b: number | bigint): number => (a < b ? -1 : a > b ? 1 : 0);

/** Lexicographic byte comparison; unlike XDR bytes this ignores the length prefix. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return cmpNum(a.length, b.length);
}

function compareSequences(a: readonly xdr.ScVal[], b: readonly xdr.ScVal[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = compareScVal(a[i] as xdr.ScVal, b[i] as xdr.ScVal);
    if (c !== 0) return c;
  }
  return cmpNum(a.length, b.length);
}

function compareAddress(a: xdr.ScAddress, b: xdr.ScAddress): number {
  if (a.type !== b.type) {
    // Account addresses sort before contract addresses in the XDR union.
    return a.type === "scAddressTypeAccount" ? -1 : 1;
  }
  if (a.type === "scAddressTypeAccount" && b.type === "scAddressTypeAccount") {
    return compareBytes(rawBytes(a.accountId.ed25519), rawBytes(b.accountId.ed25519));
  }
  if (a.type === "scAddressTypeContract" && b.type === "scAddressTypeContract") {
    return compareBytes(rawBytes(a.contractId), rawBytes(b.contractId));
  }
  throw new Error(`Address kind not supported for ordering: ${a.type}`);
}

/**
 * Total order on the ScVal variants this product builds as map keys. Throws on
 * variants it does not know instead of guessing, because a wrong order only shows
 * up later as an on-chain rejection.
 */
export function compareScVal(a: xdr.ScVal, b: xdr.ScVal): number {
  const ra = VARIANT_RANK[a.type];
  const rb = VARIANT_RANK[b.type];
  if (ra === undefined || rb === undefined) {
    throw new Error(
      `ScVal variant not supported for ordering: ${ra === undefined ? a.type : b.type}`,
    );
  }
  if (ra !== rb) return cmpNum(ra, rb);
  switch (a.type) {
    case "scvBool":
      return cmpNum(Number(a.b), Number((b as typeof a).b));
    case "scvVoid":
      return 0;
    case "scvU32":
      return cmpNum(a.u32, (b as typeof a).u32);
    case "scvI32":
      return cmpNum(a.i32, (b as typeof a).i32);
    case "scvBytes":
      return compareBytes(rawBytes(a.bytes), rawBytes((b as typeof a).bytes));
    case "scvString":
      return compareBytes(rawBytes(a.str), rawBytes((b as typeof a).str));
    case "scvSymbol":
      return compareBytes(rawBytes(a.sym), rawBytes((b as typeof a).sym));
    case "scvVec":
      return compareSequences(a.vec ?? [], (b as typeof a).vec ?? []);
    case "scvAddress":
      return compareAddress(a.address, (b as typeof a).address);
    default:
      throw new Error(`ScVal variant not supported for ordering: ${a.type}`);
  }
}

/** Build a map with keys in host order. Duplicate keys are an error, not a silent overwrite. */
export function scMap(entries: ReadonlyArray<readonly [xdr.ScVal, xdr.ScVal]>): xdr.ScVal {
  const sorted = [...entries].sort((x, y) => compareScVal(x[0], y[0]));
  for (let i = 1; i < sorted.length; i++) {
    if (
      compareScVal(
        (sorted[i - 1] as [xdr.ScVal, xdr.ScVal])[0],
        (sorted[i] as [xdr.ScVal, xdr.ScVal])[0],
      ) === 0
    ) {
      throw new Error("Duplicate key in map");
    }
  }
  return xdr.ScVal.scvMap(sorted.map(([key, val]) => new xdr.ScMapEntry({ key, val })));
}

/** A Soroban struct: a map with symbol keys, which sorts lexicographically. */
export function scStruct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return scMap(Object.entries(fields).map(([k, v]) => [sym(k), v] as const));
}

/** An unsigned 64 bit integer. */
export const u64 = (n: bigint | number | string): xdr.ScVal =>
  nativeToScVal(BigInt(n), { type: "u64" });
