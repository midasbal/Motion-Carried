import {
  type AuthorityMap,
  buildAuthorityMap,
  type Drill,
  drillEachKey,
  drillLoss,
  type RecoveryCommands,
  type ReplacementKey,
  recoveryCommands,
  renderDrill,
  renderEachKey,
  signerId,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { listKeys } from "../keystore.js";
import { authority, LIMITS_HELP, READ_OPTIONS, readAuthority } from "./authority.js";
import type { Command } from "./command.js";
import { parseClassicSigner } from "./create-classic.js";
import { emit } from "./shared.js";

export { type RecoveryCommands, recoveryCommands };

/** The words a signer is named by on this command line: a keystore name, an address or the id the map prints. */
function lostNames(texts: readonly string[], keysDir: string): string[] {
  const keys = listKeys(keysDir);
  return texts.map((t) => {
    if (/^(external|delegated):/.test(t) || StrKey.isValidEd25519PublicKey(t)) return t;
    const key = keys.find((k) => k.name === t);
    if (key) return key.publicKey;
    throw new UsageError(
      `"${t}" is not a key in your keystore, a G address or a signer id. Name the lost key with a keystore name${
        keys.length === 0
          ? " (there are no keys here: carried key list)"
          : ` (${keys.map((k) => k.name).join(", ")})`
      }, its address, or the id carried authority prints for it.`,
    );
  });
}

/** How the lost keys are written back to a person who named them wrongly. */
const unknownSigners = (names: readonly string[], map: AuthorityMap): string =>
  `${names.join(", ")} ${names.length === 1 ? "is" : "are"} not a signer of this treasury. Its signers: ${map.signers.map((s) => s.label).join("; ")}.`;

/** `--replace KEY:WEIGHT`: a classic replacement signer, by keystore name or address. */
function replacements(texts: readonly string[], keysDir: string): ReplacementKey[] {
  return texts.map((t) => {
    const s = parseClassicSigner(t, keysDir);
    return { key: s.key, weight: s.weight };
  });
}

export const drill: Command = {
  name: "drill",
  summary: "If these keys were lost: what still works, what is gone, and how to recover",
  usage:
    "carried drill <treasury> --lose KEY [--lose KEY ...] [--replace KEY:WEIGHT] [--allow-lowering]\n       carried drill <treasury> --each",
  description: [
    "Read only: a dry run. It signs nothing, sends nothing, posts nothing to the pool and needs no key, on the test network or (for a classic account) on mainnet.",
    "Given the keys that are lost, it says which capabilities remain, which are gone and why, and whether recovery is possible, that is whether the remaining signers can still change the signers and rules. When it is, it shows the governance change that would remove the lost keys, drafted by the same planner carried govern uses (its steps and its findings, including critical ones), and the carried govern command that would carry it out for real, with --key left as NAME for one of the remaining signers. When it is not, it says plainly what is gone for good and that the treasury cannot be changed again.",
    "Name a lost key with a key from your keystore, a G address (on a smart treasury that means every slot the address stands for), or, for a passkey or any other signer, the id carried authority prints. A signer that is the same key as a lost one is lost with it.",
    "--each drills every single key in turn: one line per key saying what its loss alone stops and whether the rest could repair it, then the keys whose loss alone stops something and the keys whose loss alone freezes the rules and signers for good.",
    "--replace KEY:WEIGHT (classic accounts; a keystore name or a G address, weight 1 when left out; repeat for several) adds a replacement signer in the same change, so the account keeps its number of signers. On a smart treasury add the replacement with carried govern add-signer after the recovery. --allow-lowering lets the draft lower a threshold that the remaining signers could never meet: that is a security decision, because the account then needs fewer approvals than it was set up to need, so read what the draft says it lowers before you carry it out.",
    "The exit status is 0 whenever the read worked: a drill is a report, not a check. --json carries recovery.possible.",
    LIMITS_HELP,
  ].join("\n\n"),
  positionals: authority.positionals,
  options: {
    lose: {
      type: "list",
      value: "KEY",
      help: "a lost key: a keystore name, a G address, or a signer id; repeat for several",
    },
    each: { type: "boolean", help: "drill every single key in turn instead" },
    replace: {
      type: "list",
      value: "KEY:WEIGHT",
      help: "classic accounts: add this signer in the same change (a keystore name or a G address, weight 1 when left out)",
    },
    "allow-lowering": {
      type: "boolean",
      help: "let the draft lower a threshold the remaining signers could never meet (a security decision)",
    },
    ...READ_OPTIONS,
  },
  examples: [
    "carried drill CABC... --lose alice",
    "carried drill GABC... --lose GDEF... --lose GXYZ... --json",
    "carried drill GABC... --lose alice --replace dana:1",
    "carried drill CABC... --each",
  ],
  async run(args, ctx) {
    if (args.positionals.length > 1) {
      throw new UsageError(`Unexpected "${args.positionals[1]}". Give one treasury.`);
    }
    const o = args.options;
    const lose = (o.lose as string[] | undefined) ?? [];
    const replace = (o.replace as string[] | undefined) ?? [];
    if (
      o.each === true &&
      (lose.length > 0 || replace.length > 0 || o["allow-lowering"] === true)
    ) {
      throw new UsageError(
        "--each drills every key in turn: it takes no --lose, --replace or --allow-lowering.",
      );
    }
    if (o.each !== true && lose.length === 0) {
      throw new UsageError(
        "Say which keys are lost with --lose KEY (repeat for several), or drill every key in turn with --each.",
      );
    }
    const read = await readAuthority(ctx, args.positionals[0], o);
    const map = buildAuthorityMap(read.input);
    const base = { account: read.address, network: ctx.network.name, kind: map.kind };
    if (o.each === true) {
      const each = drillEachKey(read.input);
      emit(ctx, `${renderEachKey(map, each)}\n`, { ...base, ...each });
      return 0;
    }
    if (read.input.kind === "smart" && replace.length > 0) {
      throw new UsageError(
        "--replace works on a classic account. On a smart treasury recover first, then add the replacement with carried govern add-signer.",
      );
    }
    const result: Drill = drillLoss(read.input, lostNames(lose, read.keysDir), {
      allowLowering: o["allow-lowering"] === true,
      replaceWith: replacements(replace, read.keysDir),
    });
    if (result.notFound.length > 0) throw new UsageError(unknownSigners(result.notFound, map));
    const rules = read.input.kind === "smart" ? read.input.state.rules : [];
    const how = recoveryCommands(ctx.network.name, read.address, result.draft, map, (id) =>
      rules.filter((r) => r.signers.some((s) => signerId(s) === id)).map((r) => r.id),
    );
    emit(ctx, `${renderDrill(result, how)}\n`, { ...base, ...result, commands: how.commands });
    return 0;
  },
};
