import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs the real `carried` command as its own process, the way a person's shell would, so the live
 * checks exercise the program and not a library call. A key reaches it on standard input
 * (--key-stdin), never in an argument or the environment.
 */
const cliMain = join(
  fileURLToPath(new URL("../../..", import.meta.url)),
  "packages",
  "cli",
  "dist",
  "main.js",
);

/** What a command printed with --json; the live checks read the fields they need and fail loudly on a missing one. */
// biome-ignore lint/suspicious/noExplicitAny: a parsed answer of a program under test
export type Json = Record<string, any>;

export interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The JSON the command printed (with --json), or the error object it printed. */
  readonly json: Json;
}

export interface CarriedOptions {
  /** Lines written to standard input, in the order the command reads them. */
  readonly stdin?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export function carried(args: readonly string[], opts: CarriedOptions = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliMain, ...args],
      {
        env: { ...process.env, ...opts.env },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    proc.once("error", reject);
    proc.stdin.on("error", () => {});
    proc.stdin.end(opts.stdin ? `${opts.stdin.join("\n")}\n` : "");
    proc.once("exit", (code) => {
      let json: Json = {};
      const line = stdout
        .split("\n")
        .reverse()
        .find((l) => l.startsWith("{"));
      if (line) {
        try {
          json = JSON.parse(line);
        } catch {
          // not JSON: left empty
        }
      }
      resolve({ code: code ?? 1, stdout, stderr, json });
    });
  });
}

/** Run with --json and return the result, or throw the command's own error (code and message). */
export async function carriedOk(args: readonly string[], opts: CarriedOptions = {}): Promise<Json> {
  const r = await carried([...args, "--json"], opts);
  if (r.code !== 0) {
    const e = r.json.error as { code: string; message: string } | undefined;
    throw new Error(
      e
        ? `${e.code}: ${e.message}`
        : `carried ${args[0]} exited ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`,
    );
  }
  return r.json;
}

/** Run with --json and return the refusal; fails if the command succeeded. */
export async function carriedRefused(
  args: readonly string[],
  opts: CarriedOptions = {},
): Promise<{ code: string; message: string }> {
  const r = await carried([...args, "--json"], opts);
  if (r.code === 0) throw new Error("it was accepted but should have been refused");
  const e = r.json.error as { code: string; message: string } | undefined;
  return e ?? { code: "error", message: r.stderr.trim() || r.stdout.trim() };
}

/** One answer typed on the terminal: wait until the output so far matches `expect`, then type `send` and Enter. */
export interface Typed {
  readonly expect: RegExp;
  readonly send: string;
}

const quote = (a: string): string => `'${a.replaceAll("'", `'\\''`)}'`;

/**
 * Runs `carried` on a real pseudo-terminal (util-linux `script`), the way a person at a keyboard
 * would meet it: prompts appear, answers are typed one at a time after the prompt is seen, and
 * nothing is read from a pipe. Used where the program must refuse to take an answer any other way
 * (the passphrase prompt, the y/N question, the typed end of a payee's address).
 */
export function carriedTyped(
  args: readonly string[],
  answers: readonly Typed[],
  opts: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): Promise<{ code: number; screen: string }> {
  return new Promise((resolve, reject) => {
    const command = [process.execPath, "--disable-warning=ExperimentalWarning", cliMain, ...args]
      .map(quote)
      .join(" ");
    const proc = spawn("script", ["-qefc", command, "/dev/null"], {
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let screen = "";
    let seen = 0;
    let next = 0;
    const onData = (d: Buffer): void => {
      screen += d.toString();
      const wanted = answers[next];
      if (wanted?.expect.test(screen.slice(seen))) {
        seen = screen.length;
        next += 1;
        // A moment for the program to be waiting on the key press, then the answer and Enter.
        setTimeout(() => proc.stdin.write(`${wanted.send}\r`), 150);
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`the terminal session timed out. Screen so far:\n${screen.slice(-800)}`));
    }, opts.timeoutMs ?? 90_000);
    proc.once("error", reject);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, screen });
    });
  });
}
