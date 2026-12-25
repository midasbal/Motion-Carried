import {
  FeeBumpTransaction,
  Keypair,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { toHex } from "./bytes.js";
import { assertSigningPassphrase } from "./network.js";
import { ExecutionRefused } from "./refused.js";

/**
 * Whoever signs a transaction for the account that pays and sends it: a key held in a program, a
 * wallet extension in a browser, or a person who signs elsewhere and pastes the result back. It is
 * given the unsigned envelope (base64 XDR) and the network passphrase and gives back the whole
 * signed envelope, which is the shape a wallet returns. What comes back is checked by `signWith`.
 */
export interface TxSigner {
  readonly publicKey: string;
  sign(envelopeXdr: string, networkPassphrase: string): Promise<string>;
}

/** A signer that holds the key itself (the CLI, tests). */
export function keypairSigner(keypair: Keypair): TxSigner {
  return {
    publicKey: keypair.publicKey(),
    async sign(envelopeXdr, networkPassphrase) {
      assertSigningPassphrase(networkPassphrase);
      const tx = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

/** A key or a signer, as a signer: the entry points that took a key keep taking one. */
export const asTxSigner = (who: Keypair | TxSigner): TxSigner =>
  typeof who.publicKey === "function" ? keypairSigner(who as Keypair) : (who as TxSigner);

const refused = (message: string, detail: string): ExecutionRefused =>
  new ExecutionRefused(message, detail);

/**
 * Take in a signed envelope for a transaction that was handed out to be signed. It must parse for
 * this network, be the very transaction that was exported (a signature is not part of the hash, so
 * an equal hash means nothing else changed: not the fee, the sequence number, an operation, the
 * authorization or, for a fee-bump, the transaction inside it), and carry a valid signature of
 * `signerKey`. Anything else is refused in a sentence; nothing here sends.
 */
export function acceptSigned<T extends Transaction | FeeBumpTransaction>(
  expected: T,
  text: string,
  signerKey: string,
  networkPassphrase: string,
): T {
  let signed: Transaction | FeeBumpTransaction;
  try {
    signed = TransactionBuilder.fromXDR(text.trim(), networkPassphrase);
  } catch {
    throw refused(
      "That is not a transaction envelope (base64 XDR) for this network. Copy the signed result from the wallet exactly.",
      "unreadable envelope",
    );
  }
  if (signed instanceof FeeBumpTransaction !== expected instanceof FeeBumpTransaction) {
    throw refused(
      `That is ${signed instanceof FeeBumpTransaction ? "a fee-bump" : "not a fee-bump"} envelope, and the transaction that was exported ${expected instanceof FeeBumpTransaction ? "is one" : "is not"}.`,
      "envelope kind differs",
    );
  }
  const hash = signed.hash();
  if (toHex(hash) !== toHex(expected.hash())) {
    throw refused(
      "That is not the transaction that was exported: something in it differs (the fee, the sequence number, an operation or its authorization). Sign the exported text without editing it.",
      `hash ${toHex(hash)}, expected ${toHex(expected.hash())}`,
    );
  }
  const key = Keypair.fromPublicKey(signerKey);
  if (
    !signed.signatures.some((s) => key.verify(hash, new Uint8Array(s.signature.value) as never))
  ) {
    throw refused(
      `That transaction carries no valid signature of ${signerKey}. Sign it with that account.`,
      "no signature of the expected key",
    );
  }
  return signed as T;
}

/** Ask a signer to sign a transaction and check what it gave back (see `acceptSigned`). */
export async function signWith<T extends Transaction | FeeBumpTransaction>(
  signer: TxSigner,
  tx: T,
  networkPassphrase: string,
): Promise<T> {
  assertSigningPassphrase(networkPassphrase);
  return acceptSigned(
    tx,
    await signer.sign(tx.toXDR(), networkPassphrase),
    signer.publicKey,
    networkPassphrase,
  );
}
