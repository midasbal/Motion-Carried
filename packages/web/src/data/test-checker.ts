import { readFileSync } from "node:fs";
import { type BrowserChecker, browserChecker, type CheckerRecord } from "./independent.js";

/**
 * The real checker file for the unit tests, read from contracts/artifacts, with the record the
 * build embeds. Tests start the file itself in Node; nothing stands in for it. Not part of the app.
 */
const artifacts = new URL("../../../../../contracts/artifacts/", import.meta.url);

export const recordedChecker: CheckerRecord = JSON.parse(
  readFileSync(new URL("digest_check.toolchain.json", artifacts), "utf8"),
);

export const checkerBytes = (): Uint8Array =>
  new Uint8Array(readFileSync(new URL("digest_check.wasm", artifacts)));

/** A checker over the shipped file, or over `bytes` and `record` when a test changes them. */
export function testChecker(
  bytes: () => Promise<Uint8Array> = async () => checkerBytes(),
  record: CheckerRecord = recordedChecker,
  seconds?: number,
): BrowserChecker {
  return browserChecker({ record, bytes }, seconds);
}
