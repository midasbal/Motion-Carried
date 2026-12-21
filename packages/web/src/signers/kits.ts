import { assertSigningAllowed, fromHex, type NetworkConfig, toBase64 } from "@motion-carried/core";
import type { PasskeyMaker } from "../data/passkey.js";
import type { PasskeyKit, WalletKit } from "../data/signers.js";
import { askPasskey, askPasskeyMessage, registerPasskey, relyingPartyId } from "./passkeys.js";
import {
  connectVarial,
  varialAuthEntrySigner,
  varialSignMessage,
  varialSignTransaction,
} from "./varial.js";

/** The browser's WebAuthn for the page's own site. */
export const passkeyKit = (network: NetworkConfig): PasskeyKit => ({
  rpId: relyingPartyId(),
  origin: window.location.origin,
  forProposal: (proposal, only) => askPasskey(network, proposal, only),
  forMessage: (message, only) => askPasskeyMessage(network, message, only),
});

/** Making a new passkey for the page's own site. */
export const passkeyMaker = (network: NetworkConfig): PasskeyMaker => ({
  rpId: relyingPartyId(),
  origin: window.location.origin,
  create: async (name) => {
    assertSigningAllowed(network);
    return registerPasskey(name);
  },
});

/** The Varial extension, the one wallet the page talks to directly (any other wallet goes through the paste path). */
export const varialKit = (network: NetworkConfig): WalletKit => ({
  async connect() {
    return (await connectVarial(network)).address;
  },
  signTransaction: (envelopeXdr, address) => varialSignTransaction(network, address, envelopeXdr),
  async signAuthEntry(preimageXdr, address) {
    const signed = await varialAuthEntrySigner(network, address)(preimageXdr);
    return toBase64(signed.signature);
  },
  async signMessage(message, address) {
    return fromHex(await varialSignMessage(network, address, message));
  },
});
