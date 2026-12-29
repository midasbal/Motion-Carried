import {
  assertSigningAllowed,
  accountExists as coreAccountExists,
  fundFromFriendbot,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import type { Ctx } from "../context.js";
import {
  describeKey,
  keysDirectory,
  openKey,
  removeKey,
  scanKeys,
  validName,
} from "../keystore.js";
import { askPassphrase, createStoredKey, KEY_OPTIONS } from "../secrets.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

const dirOf = (o: Record<string, unknown>): string =>
  keysDirectory(o["keys-dir"] as string | undefined);
const nameArg = (v: string | undefined): string => {
  if (!v) throw new UsageError("Give the key a name.");
  return validName(v);
};
const store = {
  "keys-dir": KEY_OPTIONS["keys-dir"],
  "passphrase-stdin": KEY_OPTIONS["passphrase-stdin"],
} as const;

/**
 * True when the account already exists on the network, false only when a service answered that it
 * does not; a failed read (Horizon, then the RPC) is raised with its sentence, so the faucet is never
 * asked on the strength of a read that did not work.
 */
function accountExists(ctx: Ctx, address: string): Promise<boolean> {
  return coreAccountExists({ horizon: ctx.horizon(), rpc: ctx.rpc() }, address);
}

/** Ask the faucet for a key already in the keystore. A failure says the key is safe and what to type next. */
async function fundKey(ctx: Ctx, name: string, publicKey: string): Promise<void> {
  try {
    await fundFromFriendbot(ctx.network, publicKey);
  } catch (e) {
    // A faucet that failed is not the last word: an account the network shows is funded.
    if (await accountExists(ctx, publicKey).catch(() => false)) return;
    throw new Error(
      `Key "${name}" is saved (${publicKey}) but is not funded: ${e instanceof Error ? e.message : String(e)} Run the same command again to fund it: carried key new ${name} --fund`,
    );
  }
}

export const keyNew: Command = {
  name: "key new",
  summary: "Make a new key, sealed with a passphrase, in the local keystore",
  usage: "carried key new <name> [--fund]",
  description:
    "Generates an Ed25519 key, encrypts it with your passphrase (scrypt and AES-256-GCM) and stores it as one file of mode 600 in a directory of mode 700. The secret is never printed. --fund asks the test network's faucet to create the account; if the faucet fails the key is kept, and the same command with --fund funds the key that exists (no passphrase asked) instead of making a new one.",
  positionals: [{ name: "name", help: "a short name: a-z, 0-9, - and _" }],
  options: {
    fund: { type: "boolean", help: "fund the new account from the testnet faucet" },
    ...store,
  },
  examples: ["carried key new alice --fund"],
  async run(args, ctx) {
    const name = nameArg(args.positionals[0]);
    const fund = args.options.fund === true;
    // Before a key is written: a network without a faucet must not leave a key behind it cannot fund.
    if (fund) assertSigningAllowed(ctx.network);
    const kept = fund ? scanKeys(dirOf(args.options)).keys.find((k) => k.name === name) : undefined;
    if (kept) {
      if (await accountExists(ctx, kept.publicKey)) {
        emit(ctx, `Key "${name}" (${kept.publicKey}) is already funded on the test network.`, {
          name,
          publicKey: kept.publicKey,
          funded: true,
        });
        return 0;
      }
      await fundKey(ctx, name, kept.publicKey);
      emit(ctx, `Funded the existing key "${name}": ${kept.publicKey} (test network).`, {
        name,
        publicKey: kept.publicKey,
        funded: true,
      });
      return 0;
    }
    const { publicKey } = await createStoredKey(
      name,
      Keypair.random(),
      args.options,
      ctx.io,
      ctx.now(),
    );
    if (fund) await fundKey(ctx, name, publicKey);
    emit(
      ctx,
      `Created key "${name}": ${publicKey}${fund ? " (funded on the test network)" : ""}\nIt is stored in ${dirOf(args.options)}. Back that directory up; without the passphrase the key cannot be recovered.`,
      { name, publicKey },
    );
    return 0;
  },
};

export const keyImport: Command = {
  name: "key import",
  summary: "Put an existing secret key into the keystore, sealed with a passphrase",
  usage: "carried key import <name>",
  description:
    "The secret is asked without echo (or, for a testnet throwaway key in automation, read from stdin with --key-stdin; line 1 the key, line 2 the passphrase with --passphrase-stdin). It is never accepted as an argument.",
  positionals: [{ name: "name", help: "a short name" }],
  options: { "key-stdin": KEY_OPTIONS["key-stdin"], ...store },
  examples: ["carried key import ops"],
  async run(args, ctx) {
    const name = nameArg(args.positionals[0]);
    let secret: string;
    if (args.options["key-stdin"]) secret = (await ctx.io.stdinLine()).trim();
    else if (ctx.io.terminal)
      secret = (await ctx.io.terminal.ask("Secret key (not shown): ", { hidden: true })).trim();
    else throw new UsageError("There is no terminal to ask the secret on. Use --key-stdin.");
    let kp: Keypair;
    try {
      kp = Keypair.fromSecret(secret);
    } catch {
      throw new UsageError("That is not a Stellar secret key.");
    }
    const { publicKey } = await createStoredKey(name, kp, args.options, ctx.io, ctx.now());
    emit(ctx, `Stored key "${name}": ${publicKey}`, { name, publicKey });
    return 0;
  },
};

export const keyList: Command = {
  name: "key list",
  summary: "List the keys in the keystore (names and public addresses)",
  usage: "carried key list",
  positionals: [],
  options: { "keys-dir": KEY_OPTIONS["keys-dir"] },
  examples: ["carried key list"],
  async run(args, ctx) {
    const { keys, broken } = scanKeys(dirOf(args.options));
    const lines = [
      ...(keys.length === 0 && broken.length === 0
        ? [`No keys in ${dirOf(args.options)}. Make one with: carried key new NAME`]
        : keys.map((k) => `${k.name.padEnd(20)} ${k.publicKey}`)),
      ...broken.map((b) => `Could not read ${b.file}: ${b.reason}`),
    ];
    emit(ctx, lines.join("\n"), { keys, broken });
    // A damaged file is reported, not hidden: the other keys are listed and the exit says so.
    return broken.length > 0 ? 1 : 0;
  },
};

export const keyShow: Command = {
  name: "key show",
  summary: "Print a key's public address (never the secret)",
  usage: "carried key show <name>",
  positionals: [{ name: "name", help: "key name" }],
  options: { "keys-dir": KEY_OPTIONS["keys-dir"] },
  examples: ["carried key show alice"],
  async run(args, ctx) {
    const k = describeKey(dirOf(args.options), nameArg(args.positionals[0]));
    emit(ctx, k.publicKey, { ...k });
    return 0;
  },
};

export const keyRemove: Command = {
  name: "key remove",
  summary: "Delete a key file from the keystore",
  usage: "carried key remove <name>",
  description:
    "Asks for the passphrase first, so a key is only removed by someone who could use it; the key cannot be recovered afterwards.",
  positionals: [{ name: "name", help: "key name" }],
  options: store,
  examples: ["carried key remove old-key"],
  async run(args, ctx) {
    const name = nameArg(args.positionals[0]);
    await openKey(
      dirOf(args.options),
      name,
      await askPassphrase(args.options, ctx.io, `Passphrase for key "${name}": `),
    );
    removeKey(dirOf(args.options), name);
    emit(ctx, `Removed key "${name}".`, { removed: name });
    return 0;
  },
};
