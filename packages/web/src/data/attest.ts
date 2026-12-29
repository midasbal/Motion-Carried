import {
  type AuditPack,
  attestationOf,
  messageSignersOf,
  type PasskeySigner,
  proofFromAssertion,
  signersToday,
  withAttestation,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import type { PasskeyKit } from "./signers.js";
import { passkeyHostSentence, signingRefusal } from "./signing.js";
import { failureText } from "./text.js";

/** What an attestation says, in the words shown before the passkey is asked. */
export const ATTESTATION_SENTENCE =
  "An attestation says that your key vouched for exactly this content. It does not say that anything the chain does not hold is true, and its time is your own word: nothing anchors it to the chain.";

/**
 * The pack with a passkey signer's attestation added: today's signers are read from the chain, the
 * passkey answers over the pack's content, and the answer is checked here before it goes in.
 */
export async function attestWithPasskey(
  app: AppEnv,
  pack: AuditPack,
  kit: PasskeyKit,
): Promise<AuditPack> {
  const refusal = signingRefusal(app);
  if (refusal) throw new Error(refusal);
  const state = await signersToday(app.readers, pack);
  if (!state) throw new Error("The treasury's signers could not be read, so nothing was signed.");
  const passkeys = messageSignersOf(state).flatMap((s): PasskeySigner[] =>
    s.kind === "passkey" ? [s.passkey] : [],
  );
  if (passkeys.length === 0) {
    throw new Error(
      "No passkey is a current signer of this treasury. A signer with a key file attests with carried audit attest.",
    );
  }
  const at = app.now();
  const message = attestationOf(pack, at);
  let response: Awaited<ReturnType<PasskeyKit["forMessage"]>>;
  try {
    response = await kit.forMessage(message, passkeys);
  } catch (e) {
    throw new Error(passkeyHostSentence(app, kit.rpId, failureText(e), passkeys));
  }
  const credential = passkeys.find(
    (k) =>
      k.credentialId.length === response.credentialId.length &&
      k.credentialId.every((b, i) => b === response.credentialId[i]),
  );
  if (!credential) {
    throw new Error(
      "A passkey answered, but it is not one of this treasury's signers. Nothing was added.",
    );
  }
  const proof = await proofFromAssertion(message, credential, credential.verifier, response, {
    rpId: kit.rpId,
    origin: kit.origin,
  });
  return withAttestation(pack, { at, proof });
}
