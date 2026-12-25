import { originsFromEnv, webSettings } from "@motion-carried/core";
import { browserListStore } from "./creation-record.js";
import { type AppEnv, makeAppEnv } from "./env.js";
import { browserIndependent } from "./independent-asset.js";
import { signerNamesHere } from "./passkey.js";
import { browserSentNotes } from "./sent-notes.js";
import { failureText } from "./text.js";
import { type KeyValueStore, storageOrRefusal, TokenStore } from "./tokens.js";

/** The app as this build configures it, or the sentence that says why the build is unusable. */
export type App = { readonly env: AppEnv } | { readonly problem: string };

function start(): App {
  try {
    const local = storageOrRefusal((): KeyValueStore => window.localStorage);
    const tokens = new TokenStore(
      local,
      storageOrRefusal((): KeyValueStore => window.sessionStorage),
    );
    return {
      env: makeAppEnv(webSettings(import.meta.env), tokens, {
        notes: browserSentNotes(local),
        origin: window.location.origin,
        sites: originsFromEnv(import.meta.env.VITE_PASSKEY_ORIGINS),
        independent: browserIndependent,
        signerNames: () => signerNamesHere(browserListStore(), window.location.hostname),
      }),
    };
  } catch (e) {
    return { problem: `This build of the app is not configured correctly: ${failureText(e)}` };
  }
}

export const app: App = start();
