import type { Command } from "./commands/command.js";
import { COMMANDS } from "./commands/registry.js";
import { GLOBAL_OPTIONS } from "./context.js";

const GROUPS: { title: string; names: string[] }[] = [
  {
    title: "Check",
    names: [
      "verify",
      "sep7",
      "inspect",
      "check",
      "authority",
      "drill",
      "attention",
      "preflight",
      "slots",
      "watch",
    ],
  },
  { title: "Rent: keep a treasury alive", names: ["health", "extend", "restore"] },
  {
    title: "Propose and approve",
    names: ["propose", "rerun", "adopt", "approve", "sign", "cancel", "withdraw", "revoke"],
  },
  {
    title: "Change signers and rules",
    names: [
      "govern add-signer",
      "govern remove-signer",
      "govern threshold",
      "govern limit",
      "govern expiry",
      "govern remove-rule",
      "govern classic",
    ],
  },
  {
    title: "Standing orders",
    names: ["order create", "order list", "order trigger", "order cancel"],
  },
  { title: "Run and move", names: ["execute", "run", "export", "import"] },
  {
    title: "Treasuries and payees",
    names: [
      "treasury add",
      "treasury list",
      "treasury register",
      "treasury create smart",
      "treasury create classic",
      "treasury carryover",
      "payee add",
      "payee list",
      "payee remove",
    ],
  },
  {
    title: "Books and audit",
    names: [
      "books",
      "books export",
      "books report",
      "books checkpoint",
      "audit pack",
      "audit verify",
      "audit attest",
    ],
  },
  {
    title: "Private reads",
    names: [
      "treasury private on",
      "treasury private off",
      "treasury read-token issue",
      "treasury read-token list",
      "treasury read-token revoke",
      "treasury read-token save",
    ],
  },
  { title: "Notifications", names: ["webhook add", "webhook list", "webhook remove"] },
  { title: "Keys", names: ["key new", "key import", "key list", "key show", "key remove"] },
];

export function overview(version: string): string {
  const l = [
    `carried ${version}: treasury operations for Stellar teams (Motion Carried)`,
    "",
    "Usage: carried <command> [arguments] [options]",
    "",
  ];
  for (const g of GROUPS) {
    l.push(`${g.title}:`);
    for (const n of g.names) {
      const c = COMMANDS.find((x) => x.name === n);
      if (c) l.push(`  ${c.name.padEnd(24)} ${c.summary}`);
    }
    l.push("");
  }
  l.push(
    "Global options (every command):",
    ...Object.entries(GLOBAL_OPTIONS).map(
      ([k, v]) => `  --${k}${"value" in v ? ` ${v.value}` : ""}`.padEnd(32) + v.help,
    ),
    "",
    "Keys: a secret key is never taken from an argument or an environment variable. Use the keystore",
    "(carried key new NAME, then --key NAME; the passphrase is asked without echo), or --key-stdin",
    "for a one-time testnet key. Run carried help <command> for any command.",
    "Signing and submitting work on the test network only; mainnet is read-only.",
  );
  return `${l.join("\n")}\n`;
}

/**
 * The longest start of the words that names a group of commands ("key", "treasury create"), with
 * the commands in it. A name that is itself a command is not a group here.
 */
export function groupOf(
  words: readonly string[],
): { name: string; members: readonly Command[] } | undefined {
  for (let n = Math.min(words.length, 2); n > 0; n--) {
    const name = words.slice(0, n).join(" ");
    const members = COMMANDS.filter((c) => c.name.startsWith(`${name} `));
    if (members.length > 0) return { name, members };
  }
  return undefined;
}

/** The commands of a group, one line each, and how to read more. */
export function groupHelp(group: { name: string; members: readonly Command[] }): string {
  const width = Math.max(...group.members.map((c) => c.name.length)) + 2;
  return [
    `carried ${group.name} has these commands:`,
    "",
    ...group.members.map((c) => `  ${c.name.padEnd(width)}${c.summary}`),
    "",
    `Run carried help <command> for one of them, for example: carried help ${group.members[0]?.name ?? group.name}`,
    "",
  ].join("\n");
}

export function commandHelp(c: Command): string {
  const l = [`${c.usage}`, "", c.summary + (c.description ? `\n\n${c.description}` : ""), ""];
  const all = { ...c.options, ...GLOBAL_OPTIONS };
  l.push("Options:");
  for (const [k, v] of Object.entries(all)) {
    const head = `  --${k}${"value" in v && v.value ? ` ${v.value}` : ""}`;
    l.push(`${head.padEnd(34)}${v.help}`);
  }
  if (c.examples.length > 0) l.push("", "Examples:", ...c.examples.map((e) => `  ${e}`));
  return `${l.join("\n")}\n`;
}
