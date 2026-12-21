import type { AssertionRequest, PasskeyCredential } from "../accounts/passkey.js";
import { messageChallenge } from "./proof.js";

/**
 * The request for a passkey's proof over a message (a read access action), the counterpart of
 * `assertionRequest` for a proposal: its challenge is the message's SEP-53 hash, which
 * `readAccessBodyFromPasskey` checks the answer against.
 */
export function messageAssertionRequest(
  message: string,
  params: { readonly rpId: string; readonly only?: readonly PasskeyCredential[] },
): AssertionRequest {
  return {
    challenge: messageChallenge(message),
    rpId: params.rpId,
    userVerification: "required",
    timeout: 120_000,
    ...(params.only
      ? {
          allowCredentials: params.only.map((c) => ({
            type: "public-key" as const,
            id: c.credentialId,
          })),
        }
      : {}),
  };
}
