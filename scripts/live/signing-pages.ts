import {
  Account,
  Asset,
  type Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

/**
 * What the web app's signing pages show and take as plain text, read and written the way a person
 * with a wallet does it. The keys stay in the process that signs and are never printed.
 */

/** The transactions in an export text: its lines that are a transaction of this network, in order. */
export function exportedTransactions(text: string, passphrase: string): string[] {
  const found: string[] = [];
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (line === "") continue;
    try {
      TransactionBuilder.fromXDR(line, passphrase);
      found.push(line);
    } catch {
      // A line that is not a transaction (the network's name, a note) is not to be signed.
    }
  }
  return found;
}

/** The pasted answer for an export: each transaction signed by the key, one signed envelope per line. */
export function signedExport(
  text: string,
  passphrase: string,
  key: Keypair,
  /** Sign as if for another network: the signature is valid there and means nothing here. */
  signAsPassphrase: string = passphrase,
): string {
  const lines = exportedTransactions(text, passphrase);
  if (lines.length === 0) throw new Error("the export holds no transaction to sign");
  return lines
    .map((xdr) => {
      const tx = TransactionBuilder.fromXDR(xdr, signAsPassphrase);
      tx.sign(key);
      return tx.toEnvelope().toXDR("base64");
    })
    .join("\n");
}

/** A payment on the same account and sequence number as `tx` but to someone else: not the proposal's transaction. */
export function otherTransaction(tx: Transaction, destination: string, passphrase: string): string {
  return new TransactionBuilder(new Account(tx.source, (BigInt(tx.sequence) - 1n).toString()), {
    fee: tx.fee,
    networkPassphrase: passphrase,
  })
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
    .setTimeout(300)
    .build()
    .toEnvelope()
    .toXDR("base64");
}

/** One answer the page's typed confirmation asks for. */
export type ConfirmAnswer =
  | { readonly name: string; readonly type: string }
  | { readonly name: string; readonly check: true };

/**
 * What to type for the confirmation inputs a page shows (by the page contract): the short id or
 * the code of the action in `confirm-id`, the last 8 characters of the n-th first-time payee in
 * `confirm-tail-N`, and a tick in `confirm-yes`.
 */
export function confirmationAnswers(
  names: readonly string[],
  code: string,
  payees: readonly string[],
): ConfirmAnswer[] {
  return names.map((name) => {
    if (name === "confirm-id") return { name, type: code };
    if (name === "confirm-yes") return { name, check: true };
    const tail = /^confirm-tail-(\d+)$/.exec(name);
    const payee = tail ? payees[Number(tail[1])] : undefined;
    if (payee === undefined)
      throw new Error(`the page asks for ${name}, which this check cannot answer`);
    return { name, type: payee.slice(-8) };
  });
}
