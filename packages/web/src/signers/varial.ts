import {
  assertSigningAllowed,
  fromBase64,
  type NetworkConfig,
  toHex,
  type WalletAuthEntrySigner,
} from "@motion-carried/core";
import * as varialModule from "@stellar/varial-sdk";

/**
 * The only code that talks to the Varial extension (the official SDF wallet SDK,
 * `@stellar/varial-sdk`). Everything it signs is built and checked by the core library.
 */

// The package ships a UMD bundle; depending on the bundler its API is the namespace or its default.
type Api = typeof varialModule;
const api: Api = ((varialModule as unknown as { default?: Api }).default ?? varialModule) as Api;

export interface VarialConnection {
  readonly address: string;
  readonly networkPassphrase: string;
}

/** Connect and refuse anything but testnet: the wallet must be on the test network. */
export async function connectVarial(network: NetworkConfig): Promise<VarialConnection> {
  assertSigningAllowed(network);
  const present = await api.isConnected();
  if (!present.isConnected) {
    throw new Error(
      "The Varial extension was not found. Install it, unlock it and reload this page.",
    );
  }
  const access = await api.requestAccess();
  if (access.error || !access.address) {
    throw new Error(
      `Varial did not share an address: ${access.error?.message ?? "request declined"}`,
    );
  }
  const details = await api.getNetworkDetails();
  if (details.error)
    throw new Error(`Varial could not report its network: ${details.error.message}`);
  if (details.networkPassphrase !== network.passphrase) {
    throw new Error(
      `Varial is on "${details.network || details.networkPassphrase}". Switch it to Testnet and connect again. This product never signs on another network.`,
    );
  }
  return { address: access.address, networkPassphrase: details.networkPassphrase };
}

/** Ask Varial to sign an authorization entry preimage for the given address. */
export const varialAuthEntrySigner =
  (network: NetworkConfig, address: string): WalletAuthEntrySigner =>
  async (preimageXdr) => {
    assertSigningAllowed(network);
    const r = await api.signAuthEntry(preimageXdr, {
      networkPassphrase: network.passphrase,
      address,
    });
    if (r.error || !r.signedAuthEntry) {
      throw new Error(`Varial did not sign: ${r.error?.message ?? "request declined"}`);
    }
    return { signature: fromBase64(r.signedAuthEntry), signerAddress: r.signerAddress };
  };

/**
 * Ask Varial to sign a short message (SEP-53) with the key of `address`; the signature comes back as
 * hex. The wallet shows the message text to the person. Used to prove, as a proposal's creator, that
 * a wallet-held key made the proposal.
 */
export async function varialSignMessage(
  network: NetworkConfig,
  address: string,
  message: string,
): Promise<string> {
  assertSigningAllowed(network);
  const r = await api.signMessage(message, { networkPassphrase: network.passphrase, address });
  if (r.error || !r.signedMessage) {
    throw new Error(`Varial did not sign the message: ${r.error?.message ?? "request declined"}`);
  }
  const bytes =
    typeof r.signedMessage === "string"
      ? fromBase64(r.signedMessage)
      : new Uint8Array(r.signedMessage as ArrayLike<number>);
  return toHex(bytes);
}

/** Ask Varial to sign a whole transaction or fee-bump envelope; the signed envelope comes back. */
export async function varialSignTransaction(
  network: NetworkConfig,
  address: string,
  envelopeXdr: string,
): Promise<string> {
  assertSigningAllowed(network);
  const r = await api.signTransaction(envelopeXdr, {
    networkPassphrase: network.passphrase,
    address,
  });
  if (r.error || !r.signedTxXdr) {
    throw new Error(`Varial did not sign: ${r.error?.message ?? "request declined"}`);
  }
  return r.signedTxXdr;
}
