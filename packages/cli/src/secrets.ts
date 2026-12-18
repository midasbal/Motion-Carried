import { assertSigningAllowed, type NetworkConfig } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import type { Io } from "./io.js";
import { keysDirectory, openKey, saveKey } from "./keystore.js";

/**
 * How a command gets a key to sign with. There are three ways and no other:
 *
 *   --key NAME        a key from the local keystore; the passphrase is asked without echo
 *                     (or, for automation, read from stdin with --passphrase-stdin);
 *   --key-stdin       a one-time testnet key, read from standard input, never written to disk;
 *   (nothing else)    in particular no argument and no environment variable.
 *
 * An environment variable is not accepted at all. It is inherited by every child process, shown by
 * `ps e` and by crash reports, and kept by many shells and CI logs. That is the same exposure as
 * the command line, only less visible, so it is closed rather than limited.
 *
 * Standard input carries lines in a fixed order: the key (with --key-stdin), then the passphrase
 * (with --passphrase-stdin). Anything that reads stdin is for testnet automation, and the guard in
 * core refuses to sign on any other network whatever way the key arrived.
 */
export interface KeyOptions {
  readonly key?: string;
  readonly "key-stdin"?: boolean;
  readonly "passphrase-stdin"?: boolean;
  readonly "keys-dir"?: string;
}

export const KEY_OPTIONS = {
  key: {
    type: "string",
    value: "NAME",
    help: "sign with this key from the keystore (carried key list)",
  },
  "key-stdin": {
    type: "boolean",
    help: "read a one-time testnet secret key from stdin (line 1); never saved. For automation",
  },
  "passphrase-stdin": {
    type: "boolean",
    help: "read the keystore passphrase from stdin instead of asking (after the key line, if any)",
  },
  "keys-dir": {
    type: "string",
    value: "DIR",
    help: "keystore directory (default ~/.config/motion-carried/keys)",
  },
} as const;

export interface Signer {
  readonly keypair: Keypair;
  /** Where it came from, for the log line. Never the key itself. */
  readonly source: string;
}

export async function loadSigner(
  opts: KeyOptions,
  network: NetworkConfig,
  io: Io,
): Promise<Signer> {
  assertSigningAllowed(network);
  if (opts["key-stdin"] && opts.key)
    throw new UsageError("Use either --key NAME or --key-stdin, not both.");
  if (opts["key-stdin"]) {
    const line = (await io.stdinLine()).trim();
    let kp: Keypair;
    try {
      kp = Keypair.fromSecret(line);
    } catch {
      throw new UsageError("The first line of standard input is not a Stellar secret key.");
    }
    io.err("Using a one-time testnet key from standard input (not saved).\n");
    return { keypair: kp, source: "stdin" };
  }
  if (!opts.key) {
    throw new UsageError(
      "This command signs, so it needs a key: --key NAME (see carried key list; create one with carried key new NAME), or --key-stdin for a testnet throwaway key.",
    );
  }
  const passphrase = await askPassphrase(opts, io, `Passphrase for key "${opts.key}": `);
  const kp = await openKey(keysDirectory(opts["keys-dir"]), opts.key, passphrase);
  return { keypair: kp, source: `keystore:${opts.key}` };
}

export async function askPassphrase(opts: KeyOptions, io: Io, prompt: string): Promise<string> {
  if (opts["passphrase-stdin"]) return io.stdinLine();
  if (!io.terminal) {
    throw new UsageError(
      "There is no terminal to ask the passphrase on. For automation on testnet, pipe it with --passphrase-stdin.",
    );
  }
  return io.terminal.ask(prompt, { hidden: true });
}

/** Create a key and seal it; the passphrase is asked twice on a terminal. */
export async function createStoredKey(
  name: string,
  keypair: Keypair,
  opts: KeyOptions,
  io: Io,
  now: number,
): Promise<{ publicKey: string }> {
  let passphrase: string;
  if (opts["passphrase-stdin"]) {
    passphrase = await io.stdinLine();
  } else {
    if (!io.terminal) {
      throw new UsageError(
        "There is no terminal to ask a passphrase on. Pipe one with --passphrase-stdin.",
      );
    }
    const a = await io.terminal.ask("New passphrase (at least 8 characters): ", { hidden: true });
    const b = await io.terminal.ask("Again: ", { hidden: true });
    if (a !== b) throw new UsageError("The two passphrases differ.");
    passphrase = a;
  }
  const info = await saveKey(keysDirectory(opts["keys-dir"]), name, keypair, passphrase, now);
  return { publicKey: info.publicKey };
}
