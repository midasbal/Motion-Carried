import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { digestCheckBinary, repoPath } from "./live/repo.js";

/**
 * The two other implementations of the digest and decode checks, as a test starts them: the
 * native program (one process answers many request lines) and the WebAssembly file the browser
 * loads (started in this process). Both speak the one line protocol described in
 * contracts/digest-check/vectors.json. Nothing here is part of the product.
 */

export interface LineChecker {
  readonly name: string;
  /** One answer line for each request line, in order. */
  ask(lines: readonly string[]): string[];
}

export const wasmFile = repoPath("contracts", "artifacts", "digest_check.wasm");

// Node has WebAssembly; the library's types do not declare it, so the little used here is declared.
declare const WebAssembly: {
  instantiate(bytes: Uint8Array, imports: object): Promise<{ instance: { exports: object } }>;
};

interface Exports {
  memory: { buffer: ArrayBuffer };
  alloc: (n: number) => number;
  answer_line: (p: number, n: number) => number;
  release: (p: number, n: number) => void;
}

/** The shipped WebAssembly file, or why it is not there. */
export async function wasmChecker(): Promise<LineChecker | { skip: string }> {
  if (!existsSync(wasmFile)) {
    return { skip: `${wasmFile} is missing: run npm run digest:wasm to build it` };
  }
  const { instance } = await WebAssembly.instantiate(new Uint8Array(readFileSync(wasmFile)), {});
  const x = instance.exports as Exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const one = (line: string): string => {
    const bytes = encoder.encode(line);
    const at = x.alloc(bytes.length);
    new Uint8Array(x.memory.buffer, at, bytes.length).set(bytes);
    const out = x.answer_line(at, bytes.length);
    const size = new DataView(x.memory.buffer).getUint32(out, true);
    const text = decoder.decode(new Uint8Array(x.memory.buffer, out + 4, size));
    x.release(out, 4 + size);
    return text;
  };
  return { name: "WebAssembly", ask: (lines) => lines.map(one) };
}

/** The stamp the native program must report: sha256 of the four source files it was built from. */
export function sourceStamp(): string {
  const h = createHash("sha256");
  for (const f of ["lib.rs", "gov.rs", "main.rs", "wasm.rs"]) {
    h.update(readFileSync(repoPath("contracts", "digest-check", "src", f)));
  }
  return h.digest("hex");
}

function ask(bin: string, lines: readonly string[]): string[] {
  const run = spawnSync(bin, [], {
    input: `${lines.join("\n")}\n`,
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
  if (run.status !== 0) throw new Error(`the native checker exited with ${run.status}`);
  return run.stdout.split("\n").slice(0, lines.length);
}

/** The native program, if it is built from the source in this repository, or why it cannot be used. */
export function nativeChecker(): LineChecker | { skip: string } {
  try {
    accessSync(digestCheckBinary, constants.X_OK);
  } catch {
    return {
      skip: "the native checker is not built: run npm run digest:build (it is not built by npm test)",
    };
  }
  const [stamp] = ask(digestCheckBinary, ["version"]);
  if (stamp !== sourceStamp()) {
    return {
      skip: "the native checker was built from other source than this repository's: run npm run digest:build",
    };
  }
  return { name: "native Rust", ask: (lines) => ask(digestCheckBinary, lines) };
}

export const isSkip = (c: LineChecker | { skip: string }): c is { skip: string } => "skip" in c;

/** Whether a checker's answer is the expected one: a refusal is any answer that starts with `error`. */
export function agrees(expected: string, answer: string | undefined): boolean {
  return expected === "error" ? (answer ?? "").startsWith("error") : answer === expected;
}
