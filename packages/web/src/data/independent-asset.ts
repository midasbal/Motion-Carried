import { sha256, sourceStamp } from "../../../../contracts/artifacts/digest_check.toolchain.json";
import wasmUrl from "../../../../contracts/artifacts/digest_check.wasm?url";
import { type BrowserChecker, browserChecker, type CheckerRecord } from "./independent.js";

/**
 * The checker file as this build ships it: the WebAssembly file from contracts/artifacts, emitted
 * with a hashed name by the build, and the record next to it (its sha256 and source stamp), which
 * the build embeds. Kept apart from the loader so the loader's tests need no bundler.
 */
export const checkerRecord: CheckerRecord = {
  sha256,
  sourceStamp,
};

export const browserIndependent: BrowserChecker = browserChecker({
  record: checkerRecord,
  bytes: async () => {
    const response = await fetch(wasmUrl);
    if (!response.ok) throw new Error(`the site answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  },
});
