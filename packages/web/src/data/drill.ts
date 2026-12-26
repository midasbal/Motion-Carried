import {
  type AuthorityInput,
  type AuthorityMap,
  buildAuthorityMap,
  type Drill,
  drillEachKey,
  drillLoss,
  type MapSigner,
  plain as plainLine,
  type RecoveryCommands,
  type ReplacementKey,
  recoveryCommands,
  renderDrill,
  renderEachKey,
  signerId,
  signerLabel,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { isClassic } from "./treasury.js";
import type { TreasuryReads } from "./treasury-read.js";

const plain = (s: string): string => plainLine(s, { keep: "\n" });

/** The keys of a treasury, as the drill offers them to be marked lost: the same ids `carried authority` prints. */
export interface DrillChoices {
  readonly classic: boolean;
  readonly signers: readonly { readonly id: string; readonly label: string }[];
}

/** The authority input with the page's own names for signers, the same way the treasury page's map is drawn. */
async function inputOf(
  app: AppEnv,
  treasury: string,
  reads: TreasuryReads | undefined,
): Promise<AuthorityInput> {
  const input = await (reads ? reads.authority() : readInput(app, treasury));
  const names = app.signerNames();
  return input.kind === "classic" ? input : { ...input, label: (s) => signerLabel(s, names) };
}

async function readInput(app: AppEnv, treasury: string): Promise<AuthorityInput> {
  const { readAuthorityInput } = await import("@motion-carried/core");
  return readAuthorityInput(app.readers, app.network, treasury, isClassic(treasury));
}

export async function loadDrillChoices(
  app: AppEnv,
  treasury: string,
  reads?: TreasuryReads,
): Promise<DrillChoices> {
  const map = buildAuthorityMap(await inputOf(app, treasury, reads));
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

/** `G...` or `G...:WEIGHT` per line: the replacement signers of a classic account. */
export function parseReplacements(text: string): ReplacementKey[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .map((l) => {
      const [key = "", weight] = l.split(":");
      if (!StrKey.isValidEd25519PublicKey(key.trim())) {
        throw new Error(
          `"${l}" is not a replacement signer: write a G address, then :WEIGHT if it is not 1.`,
        );
      }
      const w = weight === undefined ? 1 : Number(weight);
      if (!Number.isInteger(w) || w < 1 || w > 255) {
        throw new Error(`The weight in "${l}" must be a whole number from 1 to 255.`);
      }
      return { key: key.trim(), weight: w };
    });
}

/** The drill for the keys marked lost: read only, nothing is signed, sent or posted. */
export async function runDrill(
  app: AppEnv,
  treasury: string,
  lost: readonly string[],
  options: { allowLowering?: boolean; replace?: string } = {},
  reads?: TreasuryReads,
): Promise<DrillAnswer> {
  if (lost.length === 0) {
    throw new Error("Mark at least one key as lost, or drill every key in turn.");
  }
  const input = await inputOf(app, treasury, reads);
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
  treasury: string,
  reads?: TreasuryReads,
): Promise<DrillAnswer> {
  const input = await inputOf(app, treasury, reads);
  const map = buildAuthorityMap(input);
  return {
    text: plain(renderEachKey(map, drillEachKey(input))),
    possible: undefined,
    commands: [],
  };
}
