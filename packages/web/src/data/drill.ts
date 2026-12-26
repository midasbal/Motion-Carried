import {
  type AuthorityInput,
  type AuthorityMap,
  buildAuthorityMap,
  type Drill,
  drillEachKey,
  drillLoss,
  type MapSigner,
  parseClassicSignerLine,
  plain as plainLine,
  type RecoveryCommands,
  type ReplacementKey,
  recoveryCommands,
  renderDrill,
  renderEachKey,
  signerId,
  signerLabel,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import type { TreasuryReads } from "./treasury-read.js";

const plain = (s: string): string => plainLine(s, { keep: "\n" });

/** The keys of a treasury, as the drill offers them to be marked lost: the same ids `carried authority` prints. */
export interface DrillChoices {
  readonly classic: boolean;
  readonly signers: readonly { readonly id: string; readonly label: string }[];
}

/** The authority input with the page's own names for signers, the same way the treasury page's map is drawn. */
async function inputOf(app: AppEnv, reads: TreasuryReads): Promise<AuthorityInput> {
  const input = await reads.authority();
  const names = app.signerNames();
  return input.kind === "classic" ? input : { ...input, label: (s) => signerLabel(s, names) };
}

export async function loadDrillChoices(app: AppEnv, reads: TreasuryReads): Promise<DrillChoices> {
  const map = buildAuthorityMap(await inputOf(app, reads));
  return {
    classic: map.kind === "classic",
    signers: map.signers.map((s: MapSigner) => ({ id: s.id, label: plain(s.label) })),
  };
}

/** What a drill says: the words of `carried drill`, and the facts a script can compare. */
export interface DrillAnswer {
  /** The drill in the words of the command line, with the carried govern commands that would carry out the recovery. */
  readonly text: string;
  /** Whether the remaining signers could still change the signers and rules; undefined for the each-key drill. */
  readonly possible: boolean | undefined;
  readonly commands: readonly string[];
}

/**
 * The replacement signers of a classic account, one per line, read by the same reader as the
 * command line's `--replace` and `carried create`: the same lines are taken and the same refused.
 * A page has no keystore, so a name is answered with a request for the signer's address.
 */
export function parseReplacements(text: string): ReplacementKey[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .map((l) => {
      const line = parseClassicSignerLine(l);
      if (line.kind === "refused") throw new Error(line.problem);
      if (line.kind === "name") {
        throw new Error(
          `"${l}" is not a replacement signer: this page holds no keys by name, so write the signer's G address, then :WEIGHT if it is not 1.`,
        );
      }
      return { key: line.key, weight: line.weight };
    });
}

/** The drill for the keys marked lost: read only, nothing is signed, sent or posted. */
export async function runDrill(
  app: AppEnv,
  treasury: string,
  lost: readonly string[],
  reads: TreasuryReads,
  options: { allowLowering?: boolean; replace?: string } = {},
): Promise<DrillAnswer> {
  if (lost.length === 0) {
    throw new Error("Mark at least one key as lost, or drill every key in turn.");
  }
  const input = await inputOf(app, reads);
  const map = buildAuthorityMap(input);
  const replaceWith = options.replace ? parseReplacements(options.replace) : [];
  if (input.kind === "smart" && replaceWith.length > 0) {
    throw new Error(
      "A replacement signer is added in the same change on a classic account. On a smart treasury recover first, then add the replacement with the governance page.",
    );
  }
  const result: Drill = drillLoss(input, lost, {
    allowLowering: options.allowLowering === true,
    replaceWith,
  });
  if (result.notFound.length > 0) {
    throw new Error(
      `${result.notFound.join(", ")} ${result.notFound.length === 1 ? "is" : "are"} not a signer of this treasury. Its signers: ${map.signers.map((s) => s.label).join("; ")}.`,
    );
  }
  const rules = input.kind === "smart" ? input.state.rules : [];
  const how: RecoveryCommands = recoveryCommands(
    app.network.name,
    treasury,
    result.draft,
    map as AuthorityMap,
    (id) => rules.filter((r) => r.signers.some((s) => signerId(s) === id)).map((r) => r.id),
  );
  return {
    text: plain(renderDrill(result, how)),
    possible: result.recovery.possible,
    commands: how.commands,
  };
}

/** The drill of every single key in turn, as `carried drill --each`. */
export async function runDrillEach(
  app: AppEnv,
  _treasury: string,
  reads: TreasuryReads,
): Promise<DrillAnswer> {
  const input = await inputOf(app, reads);
  const map = buildAuthorityMap(input);
  return {
    text: plain(renderEachKey(map, drillEachKey(input))),
    possible: undefined,
    commands: [],
  };
}
