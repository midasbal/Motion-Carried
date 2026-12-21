import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePasskeySignerText, passkeySignerText } from "./passkey-signer.js";

const credential = {
  publicKey65: new Uint8Array([4, ...Array.from({ length: 64 }, (_, i) => i)]),
  credentialId: new Uint8Array([9, 8, 7, 6]),
};

test("a passkey signer line reads back to the key data it was written from", () => {
  const read = parsePasskeySignerText(` ${passkeySignerText(credential)}\n`);
  assert.deepEqual([...read.keyData], [...credential.publicKey65, ...credential.credentialId]);
  assert.match(read.fingerprint, /^[0-9a-f]{8}$/);
});

test("a passkey signer line that was cut or changed is refused", () => {
  const line = passkeySignerText(credential);
  const at = 20;
  const changed = `${line.slice(0, at)}${line[at] === "a" ? "b" : "a"}${line.slice(at + 1)}`;
  assert.throws(() => parsePasskeySignerText(changed), /does not match its check/);
  assert.throws(() => parsePasskeySignerText(line.slice(0, -3)), /not a whole passkey/);
  assert.throws(() => parsePasskeySignerText("passkey:00-00000000"), /does not hold/);
});
