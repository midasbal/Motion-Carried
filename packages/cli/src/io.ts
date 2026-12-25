import { closeSync, openSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { ReadStream } from "node:tty";
import { plain } from "@motion-carried/core";
import { UsageError } from "./args.js";

/**
 * Everything the commands need from the outside world, so tests can run them without a terminal:
 * output, a terminal for questions (never stdin when stdin carries data), the lines of piped stdin.
 */
export interface Terminal {
  /** Ask a question and read one line. Hidden input is not echoed. */
  ask(prompt: string, opts?: { hidden?: boolean }): Promise<string>;
}

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** Absent when there is no terminal to ask on (a pipe, a service). */
  readonly terminal: Terminal | undefined;
  /** The lines of piped stdin, read once and in order. Never read unless a flag asks for it. */
  stdinLine(): Promise<string>;
}

const MAX_STDIN = 8192;

/**
 * Ask one question on a terminal stream in raw mode, so nothing is echoed unless we echo it. Enter
 * ends the line, backspace edits, Ctrl-C and Ctrl-D stop. The stream is released afterwards so the
 * process can exit.
 */
function askOn(stream: ReadStream, prompt: string, hidden: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let line = "";
    const finish = (fn: () => void): void => {
      stream.off("data", onData);
      stream.setRawMode(false);
      stream.pause();
      process.stderr.write("\n");
      fn();
    };
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\n" || ch === "\r") {
          finish(() => resolve(line));
          return;
        }
        if (ch === "\u0003" || ch === "\u0004") {
          finish(() => reject(new Error("Interrupted")));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          line = line.slice(0, -1);
          continue;
        }
        line += ch;
        if (!hidden) process.stderr.write(ch);
        if (line.length > MAX_STDIN) {
          finish(() => reject(new Error("That line is too long")));
          return;
        }
      }
    };
    process.stderr.write(prompt);
    stream.setRawMode(true);
    stream.resume();
    stream.on("data", onData);
  });
}

/** The controlling terminal: stdin when it is a terminal, otherwise /dev/tty when there is one. */
function openTerminal(): Terminal | undefined {
  if (process.stdin.isTTY) {
    return {
      ask: (prompt, opts) => askOn(process.stdin as ReadStream, prompt, opts?.hidden === true),
    };
  }
  try {
    closeSync(openSync("/dev/tty", "r+"));
  } catch {
    return undefined;
  }
  return {
    async ask(prompt, opts) {
      const tty = new ReadStream(openSync("/dev/tty", "r+"));
      try {
        return await askOn(tty, prompt, opts?.hidden === true);
      } finally {
        tty.destroy();
      }
    },
  };
}

/**
 * What reaches a terminal passes through here last, whatever a command printed: control sequences
 * and invisible direction marks in any text (a label, a memo, a server's error) become visible
 * escapes. Newlines and tabs stay, because the commands print their own lines; a field that is
 * data is made one line earlier, by plain() in the renderer. With `json`, standard output is
 * JSON, so the escape is the JSON one and parses back to the same text.
 */
export function plainIo(io: Io, json: boolean): Io {
  const keep = "\n\t";
  const terminal = io.terminal;
  return {
    out: (t) => io.out(plain(t, { keep, json })),
    err: (t) => io.err(plain(t, { keep })),
    terminal: terminal
      ? { ask: (prompt, opts) => terminal.ask(plain(prompt, { keep }), opts) }
      : undefined,
    stdinLine: () => io.stdinLine(),
  };
}

let brokenPipeIgnored = false;

/**
 * The real process. Standard input is read only when it is a pipe or a file: a terminal would echo
 * a secret key or passphrase as it is typed, so reading one from a terminal is refused (the
 * prompts for a key and a passphrase use the terminal without echo instead).
 */
export function processIo(stdin: AsyncIterable<Buffer> & { isTTY?: boolean } = process.stdin): Io {
  let chunks: AsyncIterator<Buffer> | undefined;
  const decoder = new StringDecoder("utf8");
  const lines: string[] = [];
  // The start of a line whose end has not arrived yet.
  let partial = "";
  let ended = false;
  // A reader that closes the pipe early (`carried verify X | head`) must not turn the rest of the
  // output into a crash: the command carries on and ends with its own exit status.
  if (!brokenPipeIgnored) {
    brokenPipeIgnored = true;
    for (const stream of [process.stdout, process.stderr]) {
      stream.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code !== "EPIPE") throw e;
      });
    }
  }
  return {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    terminal: openTerminal(),
    async stdinLine() {
      if (stdin.isTTY) {
        throw new UsageError(
          "Standard input is a terminal, and what you type there would show on the screen. --key-stdin and --passphrase-stdin read a piped line (for example from a file or a pipe). To type a secret, leave them out: the key and passphrase prompts do not echo.",
        );
      }
      chunks ??= stdin[Symbol.asyncIterator]();
      // A line is handed over as soon as it is complete: a parent that keeps the pipe open after
      // writing the passphrase must not be waited on until the pipe closes.
      while (lines.length === 0 && !ended) {
        const next = await chunks.next();
        if (next.done) {
          ended = true;
          partial += decoder.end();
          if (partial !== "") lines.push(partial);
          partial = "";
          break;
        }
        const parts = (partial + decoder.write(next.value)).split(/\r?\n/);
        partial = parts.pop() ?? "";
        lines.push(...parts);
        if (partial.length > MAX_STDIN || lines.some((l) => l.length > MAX_STDIN)) {
          throw new Error("A line of standard input is longer than any key or passphrase");
        }
      }
      const next = lines.shift();
      if (next === undefined || next === "") throw new Error("Standard input has no more lines");
      return next;
    },
  };
}
