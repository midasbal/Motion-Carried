import {
  type AssertionRequest,
  type AssertionResponse,
  assertionRequest,
  assertSigningAllowed,
  creationRequest,
  messageAssertionRequest,
  type NetworkConfig,
  type ParsedRegistration,
  parseRegistration,
  type SmartProposal,
} from "@motion-carried/core";

/**
 * The only calls into the browser's WebAuthn API. Everything before and after
 * them (requests, parsing, checks, approvals) is the core library.
 */

/** Passkeys are bound to the host name; localhost works for local development. */
export const relyingPartyId = (): string => window.location.hostname;

export interface RegisteredPasskey extends ParsedRegistration {
  readonly name: string;
  readonly transports: readonly string[];
}

export async function registerPasskey(name: string): Promise<RegisteredPasskey> {
  const rpId = relyingPartyId();
  const req = creationRequest({ rpId, rpName: "Motion Carried", name });
  const credential = await navigator.credentials.create({
    publicKey: {
      rp: req.rp,
      user: { ...req.user, id: buf(req.user.id) },
      challenge: buf(req.challenge),
      pubKeyCredParams: [...req.pubKeyCredParams],
      authenticatorSelection: { ...req.authenticatorSelection },
      attestation: req.attestation,
      timeout: req.timeout,
    },
  });
  if (!(credential instanceof PublicKeyCredential)) throw new Error("No passkey was created");
  const response = credential.response;
  if (!(response instanceof AuthenticatorAttestationResponse)) {
    throw new Error("The browser did not return an attestation");
  }
  const spki = response.getPublicKey?.();
  const parsed = parseRegistration({
    attestationObject: new Uint8Array(response.attestationObject),
    rpId,
    ...(spki ? { spkiPublicKey: new Uint8Array(spki) } : {}),
  });
  if (!equalIds(parsed.credentialId, new Uint8Array(credential.rawId))) {
    throw new Error(
      "The credential id in the attestation differs from the one the browser reports",
    );
  }
  return { ...parsed, name, transports: response.getTransports?.() ?? [] };
}

/** A copy typed as a plain ArrayBuffer view, which the DOM types require for binary options. */
const buf = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);

const equalIds = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

type Only = Parameters<typeof assertionRequest>[1]["only"];

/** Ask the browser for one assertion over the request's challenge. */
async function ask(req: AssertionRequest): Promise<AssertionResponse> {
  const credential = await navigator.credentials.get({
    publicKey: {
      challenge: buf(req.challenge),
      rpId: req.rpId,
      userVerification: req.userVerification,
      timeout: req.timeout,
      ...(req.allowCredentials
        ? { allowCredentials: req.allowCredentials.map((c) => ({ type: c.type, id: buf(c.id) })) }
        : {}),
    },
  });
  if (!(credential instanceof PublicKeyCredential)) throw new Error("No passkey answered");
  const r = credential.response;
  if (!(r instanceof AuthenticatorAssertionResponse)) {
    throw new Error("The browser did not return an assertion");
  }
  return {
    credentialId: new Uint8Array(credential.rawId),
    signature: new Uint8Array(r.signature),
    authenticatorData: new Uint8Array(r.authenticatorData),
    clientDataJson: new Uint8Array(r.clientDataJSON),
  };
}

/** Ask for one approval. With no `only` list the browser shows its own picker of this site's passkeys. */
export async function askPasskey(
  network: NetworkConfig,
  proposal: SmartProposal,
  only?: Only,
): Promise<AssertionResponse> {
  assertSigningAllowed(network);
  return ask(assertionRequest(proposal, { rpId: relyingPartyId(), ...(only ? { only } : {}) }));
}

/** Ask for a passkey's proof over a message (a read access action). */
export async function askPasskeyMessage(
  network: NetworkConfig,
  message: string,
  only?: Only,
): Promise<AssertionResponse> {
  assertSigningAllowed(network);
  return ask(
    messageAssertionRequest(message, { rpId: relyingPartyId(), ...(only ? { only } : {}) }),
  );
}
