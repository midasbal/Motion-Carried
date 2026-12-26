import type { AuthorityMap, MapSigner, RecoveryDraft } from "./types.js";

/** The way a signer is named to carried govern: ed25519:G... or delegated:G..., nothing else. */
function signerSpec(s: MapSigner | undefined): string | undefined {
  if (!s?.address) return undefined;
  if (s.kind === "key") return `ed25519:${s.address}`;
  return s.kind === "delegated-account" ? `delegated:${s.address}` : undefined;
}

export interface RecoveryCommands {
  readonly commands: string[];
  /** Why there is no command, or what to know about the ones there are. */
  readonly note?: string;
}

function classicCommand(account: string, draft: RecoveryDraft): string {
  const c = draft.classic;
  const t = c?.thresholds ?? {};
  return [
    "carried govern classic",
    account,
    ...(c?.removeSigners ?? []).map((k) => `--remove-signer ${k}`),
    ...(c?.addSigners ?? []).map((a) => `--add-signer ${a.key}:${a.weight}`),
    ...(c?.masterWeight === undefined ? [] : [`--master-weight ${c.masterWeight}`]),
    ...(["low", "medium", "high"] as const).flatMap((n) =>
      t[n] === undefined ? [] : [`--${n} ${t[n]}`],
    ),
    "--key NAME",
  ].join(" ");
}

/**
 * The govern commands that carry out a drafted change. One `carried govern remove-signer` removes
 * the listed signers from the rules named, so signers drafted for different rules need a command
 * of their own; a threshold goes with the command that touches its rule.
 */
function smartCommands(
  account: string,
  draft: RecoveryDraft,
  signers: readonly MapSigner[],
  rulesOf: (signer: string) => readonly number[],
): RecoveryCommands {
  const smart = draft.smart;
  if (!smart) return { commands: [] };
  const byId = new Map(signers.map((s) => [s.id, s]));
  const removals = new Map<string, number[]>();
  for (const op of smart.ops) {
    if (op.kind === "remove-signer" && op.signer !== undefined) {
      removals.set(op.signer, [...(removals.get(op.signer) ?? []), op.ruleId]);
    }
  }
  const unnamed = [...removals.keys()].filter((id) => signerSpec(byId.get(id)) === undefined);
  if (unnamed.length > 0) {
    return {
      commands: [],
      note: `${unnamed.map((id) => byId.get(id)?.label ?? id).join("; ")} cannot be named on a command line (only an Ed25519 key or a delegated account can), so no carried govern line is printed for it.`,
    };
  }
  const groups = new Map<string, { signers: string[]; rules: number[] }>();
  for (const [id, rules] of removals) {
    const key = [...rules].sort((a, b) => a - b).join(",");
    const group = groups.get(key) ?? { signers: [], rules: [...rules].sort((a, b) => a - b) };
    group.signers.push(id);
    groups.set(key, group);
  }
  const thresholds = smart.ops.filter((o) => o.kind === "set-threshold");
  // A threshold goes with the first command that touches its rule.
  const carrier = (rule: number) => [...groups.values()].find((g) => g.rules.includes(rule));
  const commands = [...groups.values()].map((g) => {
    const everywhere = g.signers.every((id) => rulesOf(id).join(",") === g.rules.join(","));
    return [
      "carried govern remove-signer",
      account,
      ...g.signers.map((id) => `--signer ${signerSpec(byId.get(id))}`),
      ...(everywhere ? [] : g.rules.map((r) => `--rule ${r}`)),
      ...thresholds
        .filter((t) => carrier(t.ruleId) === g)
        .map((t) => `--threshold ${t.ruleId}=${t.threshold}`),
      `--via ${smart.via}`,
      "--key NAME",
    ].join(" ");
  });
  return { commands };
}

/** The commands that would carry the drill's draft out for real, or the reason there are none. */
export function recoveryCommands(
  network: string,
  account: string,
  draft: RecoveryDraft | undefined,
  map: AuthorityMap,
  rulesOf: (signer: string) => readonly number[],
): RecoveryCommands {
  if (draft?.status !== "ready") return { commands: [] };
  if (network !== "testnet") {
    return {
      commands: [],
      note: "The product changes signers and rules on the test network only; on mainnet this is a plan for your own tools.",
    };
  }
  return map.kind === "classic"
    ? { commands: [classicCommand(account, draft)] }
    : smartCommands(account, draft, map.signers, rulesOf);
}
