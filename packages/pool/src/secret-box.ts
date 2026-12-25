import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

const PREFIX = "enc1:";

/**
 * Encrypts the two values a database dump must not give away: a webhook's URL (a bearer secret for
 * a Slack or Discord channel) and its signing secret. AES-256-GCM with a random nonce per value,
 * keyed by `POOL_SECRET_KEY` (64 hex characters). Without a key the pool stores them as before and
 * says so; with one, new values are sealed and values stored earlier are sealed at the next start.
 * A sealed value is read only with the same key.
 */
export class SecretBox {
  private readonly key: Buffer;

  constructor(keyHex: string) {
    if (!/^[0-9a-f]{64}$/i.test(keyHex)) {
      throw new Error("POOL_SECRET_KEY must be 64 hexadecimal characters (32 random bytes).");
    }
    this.key = Buffer.from(keyHex, "hex");
  }

  /** A keyed hash of a value, told apart by `label`: what a dump holder cannot recompute from a guess without the key. */
  mac(label: string, value: string): string {
    return createHmac("sha256", this.key).update(`${label}\0${value}`).digest("hex");
  }

  seal(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return `${PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
  }

  open(stored: string): string {
    if (!isSealed(stored)) return stored;
    const raw = Buffer.from(stored.slice(PREFIX.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    try {
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      throw new Error(
        "A stored webhook value could not be opened: POOL_SECRET_KEY is not the key it was sealed with.",
      );
    }
  }
}

export const isSealed = (stored: string): boolean => stored.startsWith(PREFIX);

/** A value read from the database, opened when it is sealed. Without a box a sealed value is an error, never returned as text. */
export function openStored(box: SecretBox | undefined, stored: string): string {
  if (!isSealed(stored)) return stored;
  if (!box) {
    throw new Error(
      "Webhook values in this database are sealed: start the pool with POOL_SECRET_KEY.",
    );
  }
  return box.open(stored);
}

export const sealStored = (box: SecretBox | undefined, plain: string): string =>
  box ? box.seal(plain) : plain;
