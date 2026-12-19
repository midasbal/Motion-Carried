import type { Command } from "./commands/command.js";
import { COMMANDS } from "./commands/registry.js";
import { GLOBAL_OPTIONS } from "./context.js";

const GROUPS: { title: string; names: string[] }[] = [
  { title: "Check", names: ["verify", "inspect", "xray", "preflight", "slots", "watch"] },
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
  { title: "Run and move", names: ["execute", "export", "import"] },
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
    names: ["books", "books export", "books checkpoint", "audit pack", "audit verify"],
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
