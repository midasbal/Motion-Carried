import assert from "node:assert/strict";
import { test } from "node:test";
import { messageAssertionRequest } from "./message-request.js";
import { messageChallenge } from "./proof.js";

test("a passkey is asked to sign the message's hash, and only the passkeys named may answer", () => {
  const only = [{ credentialId: new Uint8Array([1, 2, 3]), publicKey65: new Uint8Array(65) }];
  const asked = messageAssertionRequest("Turn private reads on", { rpId: "localhost", only });
  assert.deepEqual(asked.challenge, messageChallenge("Turn private reads on"));
  assert.equal(asked.rpId, "localhost");
  assert.equal(asked.userVerification, "required");
  assert.deepEqual(asked.allowCredentials, [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }]);
  assert.equal(
    messageAssertionRequest("x", { rpId: "localhost" }).allowCredentials,
    undefined,
    "without a list the browser shows its own picker",
  );
});
