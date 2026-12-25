import { hostKeyOf, isClearHostKey, KEYED_DIGEST, pathKey, storedDigestOf } from "./hostkey.js";
import { openStored, type SecretBox } from "./secret-box.js";

/** The columns of a stored webhook that hold a secret or a trace of one. */
export interface WebhookSecretRow {
  readonly id: string;
  readonly url: string;
  readonly secret: string | null;
  readonly digest: string;
  readonly host_key: string;
}

/**
 * Which rows are not yet in the form this pool writes. A row can be written in an older form at
 * any time while two builds run side by side during a deploy, so this is asked again after a start
 * and not only at it. Without a key only a host key that still holds a path as text is wrong; with
 * one, values stored before it was set and plain hashes are wrong too.
 */
export const unsealedWhere = (box: SecretBox | undefined, quote: (s: string) => string): string =>
  box
    ? `url not like 'enc1:%' or digest not like ${quote(`${KEYED_DIGEST}%`)} or (host_key like '%~%' and host_key not like '%~k%') or host_key like '%/%'`
    : "host_key like '%/%'";

/** The new values of one row found by `unsealedWhere`. */
export function resealed(
  r: WebhookSecretRow,
  box: SecretBox | undefined,
): Pick<WebhookSecretRow, "url" | "secret" | "digest" | "host_key"> {
  if (!box) {
    // No key to read a sealed URL with, so the host key is made from what it already holds.
    const at = r.host_key.indexOf("/");
    const host_key =
      isClearHostKey(r.host_key) && at > 0
        ? pathKey(r.host_key.slice(0, at), r.host_key.slice(at))
        : r.host_key;
    return { url: r.url, secret: r.secret, digest: r.digest, host_key };
  }
  const url = openStored(box, r.url);
  return {
    url: box.seal(url),
    secret: r.secret === null ? null : box.seal(openStored(box, r.secret)),
    digest: r.digest.startsWith(KEYED_DIGEST) ? r.digest : storedDigestOf(r.digest, box),
    host_key: hostKeyOf(url, box),
  };
}
