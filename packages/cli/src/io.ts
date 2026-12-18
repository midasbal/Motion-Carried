import { closeSync, openSync } from "node:fs";
import { ReadStream } from "node:tty";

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
export function openTerminal(): Terminal | undefined {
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

export function processIo(): Io {
  let buffered: string[] | undefined;
  return {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    terminal: openTerminal(),
    async stdinLine() {
      if (!buffered) {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of process.stdin as AsyncIterable<Buffer>) {
          size += c.length;
          if (size > MAX_STDIN)
            throw new Error("Standard input is larger than any key or passphrase");
          chunks.push(c);
        }
        buffered = Buffer.concat(chunks).toString("utf8").split(/\r?\n/);
      }
      const next = buffered.shift();
      if (next === undefined || next === "") throw new Error("Standard input has no more lines");
      return next;
    },
  };
}
