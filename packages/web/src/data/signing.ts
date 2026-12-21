import { assertSigningAllowed, plain, whyText } from "@motion-carried/core";
import type { AppEnv } from "./env.js";

/** The sentence that says why nothing is signed or sent on this build's network, or undefined when signing is allowed (the test network). */
export function signingRefusal(app: AppEnv): string | undefined {
  try {
    assertSigningAllowed(app.network);
    return undefined;
  } catch (e) {
    return plain(whyText(e));
  }
}

/** Text lines of a pasted block, without empty ones. */
export const linesOf = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");

/** The line that opens every export: signing must happen for this network. */
export const passphraseLine = (passphrase: string): string => `Network passphrase: ${passphrase}`;

/** Said when the browser found no passkey to answer: the usual cause is the host name. */
export function passkeyHostSentence(app: AppEnv, rpId: string, why: string): string {
  return plain(
    `No passkey answered (${why}). A passkey works only on the host name it was made for, and this page is served from ${rpId}. If this treasury's passkeys were made on another host name, approve there. Sites the product accepts passkey approvals from: ${app.passkey.origins.join(", ")}.`,
  );
}
