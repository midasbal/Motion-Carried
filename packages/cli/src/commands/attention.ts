import {
  needsAttention,
  readAttention,
  renderAttention,
  type SignerRef,
  shortSignerName,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { describeKey, keysDirectory, namesByAddress, validName } from "../keystore.js";
import { KEY_OPTIONS } from "../secrets.js";
import { READ_OPTIONS } from "./authority.js";
import type { Command } from "./command.js";
import { labeller } from "./govern.js";
import { resolveSubject } from "./rent-shared.js";
import { chainReaders, emit } from "./shared.js";

/** The exit status of `--exit-code` when something waits, will soon, or could not be checked. */
export const NEEDS_ATTENTION = 5;

export const attention: Command = {
  name: "attention",
  summary: "What needs a signer now: approvals, runs, expiry, rent, limits, single keys",
  usage: "carried attention <treasury> [--key NAME] [--exit-code] [--json]",
  description: [
    "Read only: it signs nothing and sends nothing, and opens no secret key. It lists the open proposals that wait for approvals (naming who has not approved) or wait to be run, those held by a spending limit or blocked, those that expire within six hours, rent that is running out, rules that end soon, and every single key that can act alone or whose loss stops something.",
    "A check that could not be made is listed as NOT CHECKED; it never counts as nothing to do. --key NAME marks what waits on that key of your keystore (only its public address is read). For a push, run it on a timer: with --exit-code it exits 5 when something waits, will soon or could not be checked, and 0 otherwise. Single keys are how the treasury is set up and do not set the exit status.",
  ].join("\n\n"),
  positionals: [
    {
      name: "treasury",
      help: "a smart treasury (C address), a classic account (G address), or a saved name",
    },
  ],
  options: {
    key: { type: "string", value: "NAME", help: "mark what waits on this key of your keystore" },
    "exit-code": { type: "boolean", help: "exit 5 when something needs attention" },
    "keys-dir": KEY_OPTIONS["keys-dir"],
    "payees-dir": READ_OPTIONS["payees-dir"],
  },
  examples: [
    "carried attention CABC...",
    "carried attention payroll --key alice",
    "carried attention payroll --exit-code --json",
  ],
  async run(args, ctx) {
    if (args.positionals.length > 1) {
      throw new UsageError(`Unexpected "${args.positionals[1]}". Give one treasury.`);
    }
    const subject = resolveSubject(ctx, args.positionals[0], args.options);
    const keysDir = keysDirectory(args.options["keys-dir"] as string | undefined);
    let me: string | undefined;
    if (args.options.key !== undefined) {
      const name = validName(args.options.key as string);
      try {
        me = describeKey(keysDir, name).publicKey;
      } catch {
        throw new UsageError(`There is no key named "${name}" in the keystore (--key).`);
      }
    }
    const names = namesByAddress(keysDir);
    const full = labeller(keysDir, new Map());
    // A passkey's whole key data is too long for a line; its check is what the person compares.
    const label = (s: SignerRef): string =>
      s.kind === "external" && s.verifier === TESTNET_CONTRACTS.webauthnVerifier
        ? shortSignerName(s)
        : full(s);
    const found = await readAttention(
      chainReaders(ctx),
      ctx.network,
      () => ctx.client(),
      subject.address,
      {
        ...(me !== undefined ? { me } : {}),
        labelOf: label,
        labels: {
          classic: (key) => (names.has(key) ? `${names.get(key)} ${key}` : key),
          smart: label,
        },
      },
    );
    emit(ctx, renderAttention(found), { network: ctx.network.name, ...found });
    return args.options["exit-code"] === true && needsAttention(found) ? NEEDS_ATTENTION : 0;
  },
};
