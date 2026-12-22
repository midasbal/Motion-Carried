import { spawn } from "node:child_process";
import { activeSet } from "./claims.js";
import { noteRefusalIn } from "./price-block.js";
import { cliMain } from "./repo.js";
import { type Scratch, scratchDir } from "./scratch.js";
import { requireTerminal } from "./tooling.js";

/**
 * Runs the real `carried` command as its own process, the way a person's shell would, so the live
 * checks exercise the program and not a library call. A key reaches it on standard input
 * (--key-stdin), never in an argument or the environment.
 */

/** The passphrase of every keystore the live checks make. A test key only, on the test network. */
export const LIVE_PASSPHRASE = "live check passphrase";

/** How long one `carried` command may run before it is stopped and the step fails. */
export const COMMAND_TIMEOUT_MS = 10 * 60_000;

/**
 * The program writes a record of what it sent and a payee book under the person's home. A live run
 * must never touch the real ones, so every set that runs a command gets its own state, removed when
 * the process ends, unless the call passes its own.
 */
const homes = new Map<string, Scratch>();
function homeEnv(): NodeJS.ProcessEnv {
  const set = activeSet() || "alone";
  let home = homes.get(set);
  if (!home) {
    home = scratchDir(`home-${set}`);
    homes.set(set, home);
  }
  return home.env;
}

/** Arguments to sign as a key of a keystore, the passphrase on standard input. */
export function keystoreAs(keysDir: string, passphrase = LIVE_PASSPHRASE) {
  return (name: string, dir = keysDir): { args: string[]; stdin: string[] } => ({
    args: ["--key", name, "--passphrase-stdin", "--keys-dir", dir],
    stdin: [passphrase],
  });
}

/** Everything a run printed, standard error first as a person reads it. */
export const text = (r: Run): string => `${r.stderr}\n${r.stdout}`;

/** The transaction hashes of the chunks a command's JSON lists. */
export const txsOf = (j: Json): string[] =>
  ((j.chunks ?? []) as { txHash?: string }[]).map((c) => c.txHash ?? "").filter((h) => h !== "");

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
  /** Stop the command and fail the step after this long (default COMMAND_TIMEOUT_MS). */
  readonly timeoutMs?: number;
}

/** The command as a person would type it, short enough for one evidence line. */
const commandText = (args: readonly string[]): string => `carried ${args.join(" ")}`.slice(0, 160);

export function carried(args: readonly string[], opts: CarriedOptions = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliMain, ...args],
      {
        env: { ...process.env, ...homeEnv(), ...opts.env },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const limit = opts.timeoutMs ?? COMMAND_TIMEOUT_MS;
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(
        new Error(`\`${commandText(args)}\` did not finish in ${limit / 1000} s and was stopped`),
      );
    }, limit);
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    proc.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end(opts.stdin ? `${opts.stdin.join("\n")}\n` : "");
    proc.once("exit", (code) => {
      clearTimeout(timer);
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
      noteRefusalIn(`${stderr}\n${stdout}`);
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
  requireTerminal();
  return new Promise((resolve, reject) => {
    const command = [process.execPath, "--disable-warning=ExperimentalWarning", cliMain, ...args]
      .map(quote)
      .join(" ");
    const proc = spawn("script", ["-qefc", command, "/dev/null"], {
      env: { ...process.env, ...homeEnv(), ...opts.env },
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
