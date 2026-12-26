import type { AppEnv } from "../data/env.js";

/**
 * The passkey signing kit, loaded when a run needs it. A failure to load it (a lost connection, a
 * stale deploy) is the caller's to say in a sentence while the page is still as it was.
 */
export async function loadKit(app: AppEnv) {
  const { passkeyKit } = await import("../signers/kits.js");
  return passkeyKit(app.network);
}
