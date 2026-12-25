import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { contractsDir, repoPath } from "./repo.js";
import { versionIn } from "./toolchain.js";

/**
 * The independent digest check as WebAssembly, the file the web app loads. It is built from
 * contracts/digest-check with plain exports (no binding generator), shipped in
 * contracts/artifacts next to a record of the compiler that made it, its sha256 and the stamp of
 * the source it came from. A machine with the same compiler rebuilds it and compares byte for
 * byte; any other machine skips that comparison and says why, since the hash the page checks
 * before it runs the file is the recorded one either way.
 */
export const WASM_TARGET = "wasm32-unknown-unknown";
export const wasmFile = repoPath("contracts", "artifacts", "digest_check.wasm");
export const recordFile = repoPath("contracts", "artifacts", "digest_check.toolchain.json");
const sourceDir = repoPath("contracts", "digest-check", "src");

export interface WasmRecord {
  readonly file: string;
  readonly sha256: string;
  /** sha256 of lib.rs, gov.rs, main.rs and wasm.rs in that order: what the checker's `version` answer says. */
  readonly sourceStamp: string;
  readonly builtWith: {
    readonly rustc: string;
    readonly target: string;
    readonly command: string;
    readonly paths: string;
  };
}

export const COMMAND = `cargo build --release --locked --target ${WASM_TARGET} -p motion-carried-digest-check --lib`;
export const PATHS =
  "the cargo home, the rust sysroot and the contracts folder are written as /cargo, /rustc-home and /src, so the file does not depend on where they are";

export const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** The stamp the checker reports as its version: the hash of its four source files. */
export function sourceStampOf(dir: string = sourceDir): string {
  const h = createHash("sha256");
  for (const f of ["lib.rs", "gov.rs", "main.rs", "wasm.rs"]) h.update(readFileSync(join(dir, f)));
  return h.digest("hex");
}

export const readRecord = (): WasmRecord => JSON.parse(readFileSync(recordFile, "utf8"));

export function rustcVersion(): string | undefined {
  const r = spawnSync("rustc", ["--version"], { encoding: "utf8" });
  return r.status === 0 ? versionIn(r.stdout) : undefined;
}

function targetInstalled(): boolean {
  const r = spawnSync("rustc", ["--print", "target-libdir", "--target", WASM_TARGET], {
    encoding: "utf8",
  });
  return r.status === 0 && existsSync(r.stdout.trim());
}

/** One sentence for why the rebuild cannot be compared here, nothing when it can. */
export function rebuildSkip(
  recorded: WasmRecord,
  found: { rustc?: string; targetInstalled: boolean },
): string | undefined {
  if (found.rustc === undefined)
    return "this machine has no Rust, so the build was not reproduced here (run it where Rust exists)";
  if (found.rustc !== recorded.builtWith.rustc)
    return `the shipped file was built with rustc ${recorded.builtWith.rustc}, this machine has rustc ${found.rustc}: another compiler makes another file, so the byte comparison is not made (the hash the page checks before it runs the file is still the recorded one)`;
  if (!found.targetInstalled)
    return `the ${WASM_TARGET} target is not installed (rustup target add ${WASM_TARGET}), so the build was not reproduced here`;
  return undefined;
}

export const probe = (): { rustc?: string; targetInstalled: boolean } => ({
  rustc: rustcVersion(),
  targetInstalled: targetInstalled(),
});

/** Build the file into `targetDir` and return its bytes. Throws with the compiler's output when it fails. */
export function buildWasm(targetDir: string): Buffer {
  const sysroot = spawnSync("rustc", ["--print", "sysroot"], { encoding: "utf8" }).stdout.trim();
  const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
  const flags = [
    `--remap-path-prefix=${cargoHome}=/cargo`,
    `--remap-path-prefix=${sysroot}=/rustc-home`,
    `--remap-path-prefix=${contractsDir}=/src`,
  ].join(" ");
  const r = spawnSync("cargo", COMMAND.split(" ").slice(1), {
    cwd: contractsDir,
    encoding: "utf8",
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, RUSTFLAGS: flags },
  });
  if (r.status !== 0) throw new Error(`the build failed:\n${(r.stderr || r.stdout).slice(-1500)}`);
  return readFileSync(join(targetDir, WASM_TARGET, "release", "digest_check.wasm"));
}

/** What node gives for WebAssembly, typed here because the scripts' library list has no DOM types. */
interface WasmApi {
  compile(bytes: Uint8Array): Promise<unknown>;
  instantiate(module: unknown, imports: object): Promise<{ exports: Record<string, unknown> }>;
  Module: { imports(module: unknown): { module: string; name: string }[] };
}

/** Instantiate the checker file as the page does and answer request lines through its plain exports. */
export async function loadWasm(
  bytes: Uint8Array,
): Promise<{ imports: string[]; ask: (line: string) => string }> {
  const api = (globalThis as unknown as { WebAssembly: WasmApi }).WebAssembly;
  const module = await api.compile(bytes);
  const imports = api.Module.imports(module).map((i) => `${i.module}.${i.name}`);
  const { exports: x } = await api.instantiate(module, {});
  const memory = x.memory as { buffer: ArrayBuffer };
  const alloc = x.alloc as (n: number) => number;
  const answer = x.answer_line as (p: number, n: number) => number;
  const release = x.release as (p: number, n: number) => void;
  const ask = (line: string): string => {
    const request = new TextEncoder().encode(line);
    const at = alloc(request.length);
    new Uint8Array(memory.buffer, at, request.length).set(request);
    const out = answer(at, request.length);
    const n = new DataView(memory.buffer).getUint32(out, true);
    const text = new TextDecoder().decode(new Uint8Array(memory.buffer, out + 4, n));
    release(out, 4 + n);
    return text;
  };
  return { imports, ask };
}
