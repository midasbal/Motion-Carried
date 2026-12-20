import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export const PASSKEY_SITE = "https://motion-carried.vercel.app";

/**
 * A software passkey: a P-256 key that answers a WebAuthn challenge the way a device does. By
 * default it answers from the product's own site; `origin` makes it answer from another one, for
 * the tests that check a proof made on a site the pool does not trust; `answer` takes the site per call.
 */
export function makePasskey(origin: string = PASSKEY_SITE) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const publicKey65 = new Uint8Array(
    Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x as string, "base64url"),
      Buffer.from(jwk.y as string, "base64url"),
    ]),
  );
  const credentialId = new Uint8Array(randomBytes(32));
  let counter = 0;
  const answer = (challenge: Uint8Array, from: string = origin) => {
    const clientDataJson = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: Buffer.from(challenge).toString("base64url"),
        origin: from,
      }),
    );
    counter += 1;
    const authenticatorData = Buffer.concat([
      createHash("sha256").update(new URL(from).hostname).digest(),
      Buffer.from([0x1d]),
      Buffer.from([0, 0, 0, counter]),
    ]);
    const msg = Buffer.concat([
      authenticatorData,
      createHash("sha256").update(clientDataJson).digest(),
    ]);
    return {
      signature: new Uint8Array(
        sign("sha256", msg, { key: privateKey, dsaEncoding: "ieee-p1363" }),
      ),
      authenticatorData: new Uint8Array(authenticatorData),
      clientDataJson: new Uint8Array(clientDataJson),
    };
  };
  return { publicKey65, credentialId, answer };
}

export type Passkey = ReturnType<typeof makePasskey>;
