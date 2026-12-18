import { Asset, Operation, StrKey, type xdr } from "@stellar/stellar-sdk";

/** One classic payment line: a G or M address and a decimal amount with up to seven places. */
export interface ClassicPaymentLine {
  readonly to: string;
  readonly amount: string;
}

/** Native asset when `asset` is omitted, otherwise code and issuer. */
export interface ClassicAssetSpec {
  readonly code: string;
  readonly issuer: string;
}

const AMOUNT = /^\d+(\.\d{1,7})?$/;

/** Build payment operations after checking every destination and amount. */
export function classicPaymentOperations(
  lines: readonly ClassicPaymentLine[],
  asset?: ClassicAssetSpec,
): xdr.Operation[] {
  const a = asset ? new Asset(asset.code, asset.issuer) : Asset.native();
  return lines.map((l, i) => {
    if (!StrKey.isValidEd25519PublicKey(l.to) && !StrKey.isValidMed25519PublicKey(l.to)) {
      throw new Error(`Payment ${i + 1}: "${l.to}" is not a G or M address`);
    }
    if (!AMOUNT.test(l.amount) || /^0+(\.0+)?$/.test(l.amount)) {
      throw new Error(
        `Payment ${i + 1}: "${l.amount}" is not a positive amount with at most seven decimals`,
      );
    }
    return Operation.payment({ destination: l.to, asset: a, amount: l.amount });
  });
}

/** Operation that adds a signer, or changes its weight. */
export const addClassicSigner = (key: string, weight: number): xdr.Operation =>
  Operation.setOptions({ signer: { ed25519PublicKey: key, weight } });

/** Operation that removes a signer (weight 0). */
export const removeClassicSigner = (key: string): xdr.Operation =>
  Operation.setOptions({ signer: { ed25519PublicKey: key, weight: 0 } });

/** Operation that sets some or all thresholds. */
export const setClassicThresholds = (t: {
  low?: number;
  medium?: number;
  high?: number;
}): xdr.Operation =>
  Operation.setOptions({
    ...(t.low === undefined ? {} : { lowThreshold: t.low }),
    ...(t.medium === undefined ? {} : { medThreshold: t.medium }),
    ...(t.high === undefined ? {} : { highThreshold: t.high }),
  });
