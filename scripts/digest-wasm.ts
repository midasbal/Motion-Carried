import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWasm,
  COMMAND,
  PATHS,
  probe,
  readRecord,
  rebuildSkip,
  recordFile,
  rustcVersion,
  sha256,
  sourceStampOf,
  WASM_TARGET,
  type WasmRecord,
  wasmFile,
} from "./live/digest-wasm.js";

/**
 * `npm run digest:wasm` builds the independent digest check as WebAssembly and records it in
 * contracts/artifacts. `npm run digest:wasm -- --check` rebuilds it in a scratch folder and says
 * whether it is the shipped file, byte for byte (or why it cannot say on this machine).
 */
const scratch = mkdtempSync(join(tmpdir(), "carried-digest-wasm-"));
process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));

const check = process.argv.includes("--check");
const rustc = rustcVersion();
if (rustc === undefined) {
  console.error("Rust is not installed here, so the file cannot be built.");
  process.exit(2);
}
if (check) {
  const skip = rebuildSkip(readRecord(), probe());
  if (skip) {
    console.log(`Not compared: ${skip}.`);
    process.exit(0);
  }
}
const built = buildWasm(scratch);
const hash = sha256(built);
if (check) {
  const recorded = readRecord();
  const shipped = sha256(readFileSync(wasmFile));
  if (hash !== shipped || hash !== recorded.sha256 || sourceStampOf() !== recorded.sourceStamp) {
    console.error(
      `A rebuild does not give the shipped file: rebuilt ${hash}, shipped ${shipped}, recorded ${recorded.sha256}; the source stamp is ${sourceStampOf() === recorded.sourceStamp ? "the recorded one" : "not the recorded one"}. Run npm run digest:wasm and commit the result.`,
    );
    process.exit(1);
  }
  console.log(`The rebuild is the shipped file: sha256 ${hash}.`);
} else {
  // A plain file, never executable: a copy would carry the build output's mode (755) into the repository.
  writeFileSync(wasmFile, built);
  chmodSync(wasmFile, 0o644);
  const record: WasmRecord = {
    file: "digest_check.wasm",
    sha256: hash,
    sourceStamp: sourceStampOf(),
    builtWith: { rustc, target: WASM_TARGET, command: COMMAND, paths: PATHS },
  };
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  console.log(
    `Built contracts/artifacts/digest_check.wasm (${built.length} bytes), sha256 ${hash}.`,
  );
}
