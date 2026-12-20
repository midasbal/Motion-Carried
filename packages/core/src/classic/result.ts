import { xdr } from "@stellar/stellar-sdk";

/**
 * The result codes of a classic transaction in the shape Horizon uses in an error: the transaction's
 * own code, for a fee-bump the inner transaction's code, and the operations that did not succeed.
 */
export interface ResultCodes {
  readonly transaction?: string;
  readonly inner_transaction?: string;
  readonly operations?: readonly string[];
}

/** `txFeeBumpInnerFailed` as Horizon spells it, `tx_fee_bump_inner_failed`. */
const snake = (name: string): string => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Names of the operations that did not succeed, from a transaction result's operation list. */
function failedOperations(results: readonly xdr.OperationResult[]): string[] {
  return results.flatMap((r) => {
    if (r.type !== "opInner") return [snake(r.type)];
    const name = r.value.value.type;
    return name.endsWith("Success") ? [] : [snake(name)];
  });
}

/** Read the result XDR Horizon keeps with every transaction on the chain. Undefined when it cannot be read. */
export function resultCodesOfXdr(resultXdr: string): ResultCodes | undefined {
  try {
    const result = xdr.TransactionResult.fromXDR(resultXdr, "base64").result;
    if (result.type === "txFeeBumpInnerFailed" || result.type === "txFeeBumpInnerSuccess") {
      const inner = result.value.result.result;
      return {
        transaction: snake(result.type),
        inner_transaction: snake(inner.type),
        ...(inner.type === "txFailed" ? { operations: failedOperations(inner.value) } : {}),
      };
    }
    return {
      transaction: snake(result.type),
      ...(result.type === "txFailed" ? { operations: failedOperations(result.value) } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Result codes in one line: `tx_fee_bump_inner_failed, inner tx_failed (payment_underfunded)`. */
export function describeResultCodes(codes: ResultCodes): string {
  const inner = codes.inner_transaction ? `, inner ${codes.inner_transaction}` : "";
  const ops =
    codes.operations && codes.operations.length > 0 ? ` (${codes.operations.join(", ")})` : "";
  return `${codes.transaction ?? "no transaction code"}${inner}${ops}`;
}
