import { Address, scValToNative, type Transaction } from "@stellar/stellar-sdk";
import { verifySmartProposal } from "../accounts/proposal.js";
import { toHex } from "../bytes.js";
import { parseClassicProposal } from "../classic/proposal.js";
import type { Proposal } from "../proposals/model.js";
import {
  formatAmount,
  type PayeeAsset,
  type PayeeLine,
  type PayeeMemo,
  parseAmount,
} from "./list.js";

/** One payment a proposal's chunk makes, read from the signed material, never from text stored beside it. */
export interface ProposalPayment {
  readonly chunk: number;
  readonly to: string;
  /** Base units: seven places for a classic asset, the token's own for a smart payment. */
  readonly units: bigint;
  readonly asset: PayeeAsset;
  readonly memo?: PayeeMemo;
  /** A classic payment that creates the destination account instead of paying an existing one. */
  readonly createsAccount: boolean;
}

function memoOf(tx: Transaction): PayeeMemo | undefined {
  const m = tx.memo;
  if (m.type === "text") {
    const v = m.value;
    return {
      type: "text",
      value: typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array),
    };
  }
  if (m.type === "id") return { type: "id", value: String(m.value) };
  if (m.type === "hash") {
    return { type: "hash", value: toHex(m.value as Uint8Array) };
  }
  return undefined;
}

/** Every payment out of the treasury in a proposal, in chunk order. Other operations are not payments. */
export function proposalPayments(p: Proposal): ProposalPayment[] {
  const out: ProposalPayment[] = [];
  p.chunks.forEach((chunk, index) => {
    if (p.kind === "smart") {
      const s = chunk.signable as Parameters<typeof verifySmartProposal>[0];
      for (const c of verifySmartProposal(s).contexts) {
        if (c.function !== "transfer" || c.args.length !== 3) continue;
        const [from, to, amount] = c.args.map((a) => scValToNative(a));
        if (from !== s.account || typeof amount !== "bigint") continue;
        out.push({
          chunk: index,
          to: Address.fromScVal(c.args[1] as never).toString(),
          units: amount,
          asset: { kind: "contract", contract: c.contract },
          createsAccount: false,
        });
        void to;
      }
      return;
    }
    const tx = parseClassicProposal(chunk.signable as Parameters<typeof parseClassicProposal>[0]);
    const memo = memoOf(tx);
    for (const op of tx.operations) {
      if (op.type === "payment") {
        const asset: PayeeAsset = op.asset.isNative()
          ? { kind: "native" }
          : { kind: "issued", code: op.asset.getCode(), issuer: op.asset.getIssuer() as string };
        out.push({
          chunk: index,
          to: op.destination,
          units: parseAmount(op.amount),
          asset,
          ...(memo ? { memo } : {}),
          createsAccount: false,
        });
      } else if (op.type === "createAccount") {
        out.push({
          chunk: index,
          to: op.destination,
          units: parseAmount(op.startingBalance),
          asset: { kind: "native" },
          ...(memo ? { memo } : {}),
          createsAccount: true,
        });
      }
    }
  });
  return out;
}

/**
 * A new payee list from an earlier proposal's payments (run the same payout again). The result is
 * only a draft: it is checked again against the chain like any other list.
 */
export function payeeLinesOf(p: Proposal, decimals = 7): PayeeLine[] {
  return proposalPayments(p).map((x, i) => ({
    line: i + 1,
    to: x.to,
    amount: formatAmount(x.units, decimals),
    asset: x.asset,
    ...(x.memo ? { memo: x.memo } : {}),
  }));
}
