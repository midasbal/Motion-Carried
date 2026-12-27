/**
 * What `npm run demo` is asked and what it needs to start, as plain data and pure functions with
 * no imports from the rest of the product, so the Node version is checked before anything else is
 * loaded and a unit test can drive every branch.
 */

export interface SetSpec {
  readonly name: string;
  readonly title: string;
  readonly module: string;
  /** Runs only when named with --only, and alone (its claims are the other sets' own claims). */
  readonly standalone?: boolean;
}

export const SETS: readonly SetSpec[] = [
  { name: "transfers", title: "classic and smart transfers", module: "./transfers.js" },
  { name: "mixed", title: "mixed signer types", module: "./mixed-signers.js" },
  { name: "safe", title: "the safe treasury template", module: "./safe-treasury.js" },
  { name: "wallet", title: "wallet signing", module: "./wallet-signing.js" },
  { name: "proposals", title: "smart proposals", module: "./proposals.js" },
  { name: "proposals-classic", title: "classic proposals", module: "./proposals-classic.js" },
  { name: "classic-delegate", title: "classic delegate", module: "./classic-delegate.js" },
  { name: "hardening", title: "hardening checks", module: "./hardening.js" },
  { name: "batch", title: "batch payouts", module: "./batch.js" },
  { name: "pool", title: "the signature pool", module: "./pool.js" },
  { name: "cli", title: "the command line", module: "./cli.js" },
  { name: "payouts", title: "payout composer and preflight", module: "./payouts.js" },
  { name: "books", title: "books and audit packs", module: "./books.js" },
  { name: "artifacts", title: "contract artifacts", module: "./artifacts.js" },
  { name: "govern", title: "create and govern", module: "./govern.js" },
  { name: "orders", title: "standing orders", module: "./orders.js" },
  { name: "web-govern", title: "the governance drafting page", module: "./web-govern.js" },
  { name: "web-orders", title: "standing orders on the treasury page", module: "./web-orders.js" },
  { name: "checkfix", title: "check fixes", module: "./check-fix.js" },
  { name: "authority", title: "authority map and signer-loss drill", module: "./authority.js" },
  { name: "web", title: "the web app's read pages", module: "./web.js" },
  { name: "attend", title: "attention and run when ready", module: "./attend.js" },
  { name: "web-sign", title: "the web app's signing pages", module: "./web-sign.js" },
  {
    name: "web-walk",
    title: "a new person's walk through the golden path",
    module: "./web-walk.js",
  },
  { name: "web-propose", title: "the web app's payout proposing page", module: "./web-propose.js" },
  { name: "web-create", title: "creating a treasury from the web app", module: "./web-create.js" },
  { name: "health", title: "health, extend and restore", module: "./health.js" },
  { name: "mainnet", title: "mainnet, read only", module: "./mainnet.js" },
  {
    name: "fee-bump",
    title: "a fee-bump when the fee needs one",
    module: "./fee-bump.js",
    standalone: true,
  },
  {
    name: "story",
    title: "the story: create, refuse, pay, verify, prove",
    module: "./story.js",
    standalone: true,
  },
];

/** The exit statuses of `npm run demo`: a claim that fails is 1; the others say why nothing ran. */
export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  unreachable: 3,
  sharedContracts: 4,
} as const;

/** The oldest Node the product runs on (node:sqlite, used by the pool, arrived in 22.13 without a flag). */
export const NODE_MINIMUM = { major: 22, minor: 13 } as const;

/** One sentence when this Node is too old, nothing when it is fine. */
export function nodeProblem(version: string): string | undefined {
  const [major = 0, minor = 0] = version.split(".").map((n) => Number.parseInt(n, 10));
  if (major > NODE_MINIMUM.major || (major === NODE_MINIMUM.major && minor >= NODE_MINIMUM.minor))
    return undefined;
  return `Node ${NODE_MINIMUM.major}.${NODE_MINIMUM.minor} or newer is needed, and this is Node ${version}.`;
}

export type Parsed =
  | { readonly kind: "help" }
  | { readonly kind: "list" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "run"; readonly chosen: readonly SetSpec[]; readonly digestBuild: boolean };

const FLAGS = new Set(["list", "help", "only", "from", "no-digest-build"]);
const names = SETS.map((s) => s.name).join(", ");

export function parseArgs(argv: readonly string[]): Parsed {
  const args = argv.slice(2);
  const unknownFlag = args.find((a) => a.startsWith("--") && !FLAGS.has(a.slice(2)));
  if (unknownFlag) return { kind: "error", message: `No option ${unknownFlag}. Run with --help.` };
  if (args.includes("--help")) return { kind: "help" };
  if (args.includes("--list")) return { kind: "list" };
  const value = (name: string): string | undefined | Error => {
    const i = args.indexOf(`--${name}`);
    if (i < 0) return undefined;
    const v = args[i + 1];
    return v === undefined || v.startsWith("--") ? new Error(`--${name} needs a value.`) : v;
  };
  const only = value("only");
  const from = value("from");
  for (const v of [only, from])
    if (v instanceof Error) return { kind: "error", message: v.message };
  const wanted = typeof only === "string" ? only.split(",") : undefined;
  const unknown = (wanted ?? []).filter((n) => !SETS.some((s) => s.name === n));
  if (unknown.length > 0)
    return {
      kind: "error",
      message: `No set named ${unknown.join(", ")}. The sets are: ${names}.`,
    };
  const startAt = typeof from === "string" ? SETS.findIndex((s) => s.name === from) : 0;
  if (startAt < 0)
    return { kind: "error", message: `No set named ${from}. The sets are: ${names}.` };
  if (wanted?.includes("story") && wanted.length > 1)
    return {
      kind: "error",
      message: "The story set runs alone, with one treasury of its own. Use --only story.",
    };
  const chosen = SETS.slice(startAt).filter((s) =>
    wanted ? wanted.includes(s.name) : !s.standalone,
  );
  if (chosen.length === 0) return { kind: "error", message: "Nothing to run. Run with --list." };
  return { kind: "run", chosen, digestBuild: !args.includes("--no-digest-build") };
}

export const listText = (): string =>
  SETS.map(
    (s) => `${s.name.padEnd(18)} ${s.title}${s.standalone ? ` (only with --only ${s.name})` : ""}`,
  ).join("\n");

export const helpText = (): string =>
  [
    "npm run demo -- [options]",
    "",
    "Runs the live checks on the Stellar test network and prints one table of claims, each PASS,",
    "FAIL, OBSERVED or SKIP with its evidence. The story is the short run: npm run demo -- --only story.",
    "",
    "Options:",
    "  --list               print the sets and stop",
    "  --only a,b           run just these sets (the story runs alone)",
    "  --from NAME          run this set and every one after it",
    "  --no-digest-build    do not build the independent digest check with cargo; the claims that use it are SKIP",
    "  --help               this text",
    "",
    "Exit status:",
    `  ${EXIT.ok}  every claim passed, was observed or was skipped, and no setup step broke`,
    `  ${EXIT.failed}  a claim failed or a setup step broke (or the run crashed)`,
    `  ${EXIT.usage}  a wrong option, or a Node older than ${NODE_MINIMUM.major}.${NODE_MINIMUM.minor}`,
    `  ${EXIT.unreachable}  the test network (faucet, Horizon or Soroban RPC) cannot be reached from this machine`,
    `  ${EXIT.sharedContracts}  a shared testnet contract the product builds on is missing, or archived and could not be restored`,
  ].join("\n");
