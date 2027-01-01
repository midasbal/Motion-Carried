import { assertSigningAllowed, type Proposal, plain, whyText } from "@motion-carried/core";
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

/**
 * The proposal has moved on since the page was read (cancelled, expired, run, or no longer open to
 * what was asked): said before anything is asked of the browser, and the page reads it again.
 */
export class ProposalMovedOn extends Error {
  override readonly name = "ProposalMovedOn";
}

/**
 * Read the proposal from the pool again just before a passkey or a wallet is asked to sign, and
 * stop with `verdict`'s sentence if it is no longer open to this. `verdict` is the section's own
 * (the same sentence its text gives for a proposal that is not open).
 */
export async function assertStillOpen(
  app: AppEnv,
  id: string,
  verdict: (p: Proposal) => string | undefined,
): Promise<void> {
  const { proposal } = await app.client().fetch(id);
  const why = verdict(proposal);
  if (why !== undefined) {
    throw new ProposalMovedOn(
      `${why} It changed after this page was read. Nothing was asked of the browser.`,
    );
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

/**
 * Said when the browser gave no passkey answer. When the passkeys the treasury accepts are known
 * and this browser holds passkeys of its own but none of them is one of those, that is the cause
 * and the sentence says so: the browser has nothing to answer with for this treasury. For a
 * treasury being made (no passkeys known yet) a prompt with no answer was closed: it says nothing
 * was signed and that the creation can be pressed again or finished later. Otherwise the usual
 * cause is the host name, said in a shorter paragraph.
 */
export function passkeyHostSentence(
  app: AppEnv,
  rpId: string,
  why: string,
  /** The passkeys this treasury accepts for what is being signed; absent when that is not known yet (a treasury being made). */
  accepted?: readonly { readonly keyDataHex: string }[],
): string {
  const held = new Set(app.signerNames().byKeyData?.keys() ?? []);
  const mine = accepted?.filter((k) => held.has(k.keyDataHex)).length ?? 0;
  if (accepted !== undefined && accepted.length > 0 && held.size > 0 && mine === 0) {
    return plain(
      `No passkey answered (${why}). This browser holds ${held.size} passkey${held.size === 1 ? "" : "s"} made on ${rpId}, and none of ${held.size === 1 ? "it" : "them"} is one this asks for (a signer of this treasury), so it has nothing to answer with. Use the signer's own passkey, on the device that holds it.`,
    );
  }
  if (accepted === undefined) {
    // A treasury being made: the passkeys were made here a moment ago, so a prompt with no answer
    // was closed or timed out. It is never the host name, and nothing was signed.
    return plain(
      `You closed the passkey prompt, or it timed out (${why}). Nothing was signed. Press the button again, or finish the treasury later from Finish a treasury you started.`,
    );
  }
  return plain(
    `No passkey answered (${why}). A passkey works only on the host name it was made for, and this page is on ${rpId}: if this treasury's passkeys were made elsewhere, use that site (accepted: ${app.acceptedSites.join(", ")}).`,
  );
}
