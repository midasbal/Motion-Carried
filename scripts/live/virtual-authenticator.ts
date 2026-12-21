import {
  type CreationRequest,
  creationRequest,
  type ParsedRegistration,
  parseRegistration,
} from "@motion-carried/core";
import type { Tab } from "./browser.js";

/**
 * A passkey authenticator that is software in the browser (DevTools protocol WebAuthn domain), so a
 * headless Chrome can register passkeys and answer approval prompts with no person present. The
 * browser's own WebAuthn code runs; only the key store is virtual. Shared by the passkey lab set
 * and the web app's signing set.
 */

/** Add a CTAP2 authenticator that holds discoverable credentials and verifies the user by itself. */
export async function addVirtualAuthenticator(tab: Tab): Promise<string> {
  await tab.send("WebAuthn.enable");
  const added = await tab.send<{ authenticatorId: string }>("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return added.authenticatorId;
}

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** The request as text a page can read back: every byte string as base64. */
export function creationRequestJson(req: CreationRequest): string {
  return JSON.stringify({
    ...req,
    user: { ...req.user, id: base64(req.user.id) },
    challenge: base64(req.challenge),
  });
}

/** Runs in the page: makes the credential for the request and returns what node needs to parse it. */
const CREATE = (request: string): string => `(async () => {
  const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const text = (b) => btoa(String.fromCharCode(...new Uint8Array(b)));
  const req = ${request};
  const credential = await navigator.credentials.create({
    publicKey: {
      rp: req.rp,
      user: { ...req.user, id: bytes(req.user.id) },
      challenge: bytes(req.challenge),
      pubKeyCredParams: req.pubKeyCredParams,
      authenticatorSelection: req.authenticatorSelection,
      attestation: req.attestation,
      timeout: req.timeout,
    },
  });
  const spki = credential.response.getPublicKey?.();
  return {
    rawId: text(credential.rawId),
    attestationObject: text(credential.response.attestationObject),
    ...(spki ? { spki: text(spki) } : {}),
  };
})()`;

/**
 * Make a passkey for the site the tab has open (its host name is the relying party), through the
 * same request and parser the product uses. The credential stays in the virtual authenticator.
 */
export async function registerPasskey(tab: Tab, name: string): Promise<ParsedRegistration> {
  const rpId = await tab.evaluate<string>("location.hostname");
  const made = await tab.evaluate<{ rawId: string; attestationObject: string; spki?: string }>(
    CREATE(creationRequestJson(creationRequest({ rpId, rpName: "Motion Carried", name }))),
  );
  const parsed = parseRegistration({
    attestationObject: new Uint8Array(Buffer.from(made.attestationObject, "base64")),
    rpId,
    ...(made.spki ? { spkiPublicKey: new Uint8Array(Buffer.from(made.spki, "base64")) } : {}),
  });
  if (!Buffer.from(parsed.credentialId).equals(Buffer.from(made.rawId, "base64")))
    throw new Error(
      "the credential id in the attestation differs from the one the browser reports",
    );
  return parsed;
}
