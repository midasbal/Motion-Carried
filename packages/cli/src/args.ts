/**
 * A small argument parser: long options, a few short ones, positionals, and one rule that matters
 * more than the rest. A secret key is never taken from an argument: it would sit in the shell
 * history and in the process list for anyone on the machine to read.
 */

import { containsSecretSeed } from "@motion-carried/core";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export type OptionType = "string" | "boolean" | "number" | "list";

export interface OptionSpec {
  readonly type: OptionType;
  readonly help: string;
  /** Placeholder shown in help, for options that take a value. */
  readonly value?: string;
  readonly short?: string;
}

export type Options = Readonly<Record<string, OptionSpec>>;
export type Parsed = {
  readonly positionals: string[];
  readonly options: Record<string, string | number | boolean | string[] | undefined>;
};

/** Option names that would carry a secret key. They are refused with an explanation, not ignored. */
const SECRET_OPTION =
  /^(secret|secret-?key|seed|private-?key|mnemonic|key-?secret|passphrase|password)$/i;

export function refuseSecrets(args: readonly string[]): void {
  for (const a of args) {
    const name = a.startsWith("--") ? (a.slice(2).split("=")[0] ?? "") : "";
    if (name && SECRET_OPTION.test(name)) {
      throw new UsageError(
        `--${name} does not exist on purpose: a secret is never taken from the command line, where the shell history and the process list keep it. Use a key from the keystore (--key NAME, passphrase asked without echo), or for a testnet throwaway key --key-stdin.`,
      );
    }
    // Anywhere in the argument, glued to other characters or not: the same unanchored check the
    // proposal check uses, so a seed joined to an amount, a path or a capital letter is still a
    // seed. The key's own checksum is verified too, so a pasted transaction in base64 that only
    // happens to fit the shape is not refused as a key.
    if (containsSecretSeed(a)) {
      throw new UsageError(
        "An argument looks like a secret key. A secret key is never taken from the command line. Use the keystore (carried key import NAME) or, for a testnet throwaway key, --key-stdin.",
      );
    }
  }
}

export function parseArgs(args: readonly string[], options: Options): Parsed {
  refuseSecrets(args);
  const out: Parsed["options"] = {};
  const positionals: string[] = [];
  const shorts = new Map<string, string>();
  for (const [name, spec] of Object.entries(options)) if (spec.short) shorts.set(spec.short, name);
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    let name: string | undefined;
    let inline: string | undefined;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      inline = eq === -1 ? undefined : a.slice(eq + 1);
    } else if (/^-[A-Za-z]$/.test(a)) {
      name = shorts.get(a.slice(1));
      if (!name) throw new UsageError(`Unknown option ${a}`);
    } else {
      positionals.push(a);
      continue;
    }
    const spec = options[name];
    if (!spec) throw new UsageError(`Unknown option --${name}`);
    if (spec.type === "boolean") {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      out[name] = true;
      continue;
    }
    let value = inline;
    if (value === undefined) {
      value = args[++i];
      if (value === undefined || (value.startsWith("--") && value.length > 2)) {
        throw new UsageError(`--${name} needs a value`);
      }
    }
    if (spec.type === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new UsageError(`--${name} needs a number, not "${value}"`);
      out[name] = n;
    } else if (spec.type === "list") {
      const list = (out[name] as string[] | undefined) ?? [];
      list.push(value);
      out[name] = list;
    } else {
      out[name] = value;
    }
  }
  return { positionals, options: out };
}
