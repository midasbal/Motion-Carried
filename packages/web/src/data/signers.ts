import type {
  AssertionResponse,
  PasskeyCredential,
  SmartProposal,
  TxSigner,
} from "@motion-carried/core";

/**
 * What the pages need from the browser's signers, as plain interfaces: the data layer never touches
 * `navigator` or an extension, so it is tested with stand-ins and the adapters live in `src/signers`.
 */

/** The browser's WebAuthn: one prompt per call, for the site the page is served from. */
export interface PasskeyKit {
  /** The host name passkeys are bound to. */
  readonly rpId: string;
  /** The page's origin, which an answer must have been made on. */
  readonly origin: string;
  forProposal(
    proposal: SmartProposal,
    only?: readonly PasskeyCredential[],
  ): Promise<AssertionResponse>;
  forMessage(message: string, only?: readonly PasskeyCredential[]): Promise<AssertionResponse>;
}

/** A wallet extension that signs for the address it is connected to, on the test network only. */
export interface WalletKit {
  /** Ask the person to connect and say which address will sign. */
  connect(): Promise<string>;
  /** The whole signed envelope of a transaction or a fee-bump. */
  signTransaction(envelopeXdr: string, address: string): Promise<string>;
  /** The base64 signature of an authorization entry's preimage. */
  signAuthEntry(preimageXdr: string, address: string): Promise<string>;
  /** The 64 raw bytes of a SEP-53 message signature. */
  signMessage(message: string, address: string): Promise<Uint8Array>;
}

/** The wallet as the signer of the account that pays the fees. */
export const walletTxSigner = (wallet: WalletKit, address: string): TxSigner => ({
  publicKey: address,
  sign: (envelopeXdr) => wallet.signTransaction(envelopeXdr, address),
});
