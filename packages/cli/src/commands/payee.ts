import { assertPlainText, describeRecipient } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { loadBook, payeesDirectory, saveBook, withoutPayee, withPayee } from "../payees.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

const COMMON = {
  treasury: { type: "string", value: "ADDRESS", help: "the treasury these payees belong to" },
  "payees-dir": {
    type: "string",
    value: "DIR",
    help: "where the payee book is kept (default ~/.config/motion-carried/payees)",
  },
} as const;

const treasuryOf = (o: Record<string, unknown>): string => {
  const t = o.treasury as string | undefined;
  if (!t) throw new UsageError("--treasury is required.");
  if (!StrKey.isValidEd25519PublicKey(t) && !StrKey.isValidContract(t))
    throw new UsageError(`"${t}" is not a treasury address (a G or C address).`);
  return t;
};

export const payeeAdd: Command = {
  name: "payee add",
  summary: "Give a payee a name, kept only on this machine",
  usage: "carried payee add <address> --treasury ADDRESS --name NAME",
  description:
    "The payee book is a small file on this machine, one per treasury and network. The pool's data is public, so a name never goes there: the pool is only ever told addresses. A payee in the book counts as known: a payout to it is not a first-time payment, and a new address that starts and ends like it raises a look-alike warning.",
  positionals: [
    { name: "address", help: "the payee's G or M address (a C address for a smart treasury)" },
  ],
  options: { ...COMMON, name: { type: "string", value: "NAME", help: "the name to show" } },
  examples: ['carried payee add GABC... --treasury GXYZ... --name "Ana, design"'],
  async run(args, ctx) {
    const address = args.positionals[0];
    if (!address) throw new UsageError("Give the payee's address.");
    const base = (() => {
      try {
        return describeRecipient(address).base;
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
    })();
    const dir = payeesDirectory(args.options["payees-dir"] as string | undefined);
    const treasury = treasuryOf(args.options);
    if (args.options.name !== undefined) {
      try {
        assertPlainText(args.options.name as string, "The name");
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
    }
    saveBook(
      dir,
      withPayee(
        loadBook(dir, ctx.network.name, treasury),
        base,
        args.options.name as string | undefined,
        ctx.now(),
      ),
    );
    emit(
      ctx,
      `Saved ${base}${args.options.name ? ` as "${args.options.name}"` : ""} for ${treasury} (${ctx.network.name}), on this machine only.`,
      { saved: base },
    );
    return 0;
  },
};

export const payeeList: Command = {
  name: "payee list",
  summary: "List the payees remembered on this machine for a treasury",
  usage: "carried payee list --treasury ADDRESS",
  positionals: [],
  options: COMMON,
  examples: ["carried payee list --treasury GXYZ..."],
  async run(args, ctx) {
    const book = loadBook(
      payeesDirectory(args.options["payees-dir"] as string | undefined),
      ctx.network.name,
      treasuryOf(args.options),
    );
    const rows = Object.entries(book.payees);
    emit(
      ctx,
      rows.length === 0
        ? "No payees remembered for this treasury."
        : rows.map(([a, e]) => `${a}${e.name ? `  ${e.name}` : ""}`).join("\n"),
      { payees: rows.map(([address, e]) => ({ address, ...e })) },
    );
    return 0;
  },
};

export const payeeRemove: Command = {
  name: "payee remove",
  summary: "Forget a payee on this machine",
  usage: "carried payee remove <address> --treasury ADDRESS",
  positionals: [{ name: "address", help: "the payee's address" }],
  options: COMMON,
  examples: ["carried payee remove GABC... --treasury GXYZ..."],
  async run(args, ctx) {
    const address = args.positionals[0];
    if (!address) throw new UsageError("Give the payee's address.");
    const dir = payeesDirectory(args.options["payees-dir"] as string | undefined);
    const treasury = treasuryOf(args.options);
    const base = (() => {
      try {
        return describeRecipient(address).base;
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
    })();
    saveBook(dir, withoutPayee(loadBook(dir, ctx.network.name, treasury), base));
    emit(ctx, `Forgot ${address} for ${treasury}.`, { removed: address });
    return 0;
  },
};
