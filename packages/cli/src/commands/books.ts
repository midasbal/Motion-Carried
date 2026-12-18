import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  AUDIT_LIMITS,
  buildAuditPack,
  PoolError,
  parseAuditPack,
  statementCsv,
  TESTNET_CONTRACTS,
  verifyAuditPack,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import {
  BOOKS_OPTIONS,
  booksEnv,
  bundlesOf,
  checkpointFromChain,
  loadBooks,
  treasuryAddress,
} from "../books.js";
import { renderStatement } from "../render-books.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

const LINES = {
  lines: { type: "number", value: "N", help: "movements shown per asset (default 15)" },
  all: { type: "boolean", help: "show every movement" },
} as const;

function writeOut(path: string, text: string): void {
  mkdirSync(dirname(path) || ".", { recursive: true });
  writeFileSync(path, text, { mode: 0o644 });
}

export const books: Command = {
  name: "books",
  summary: "A treasury's statement, proved against the chain: movements, balances, dust, approvers",
  usage: "carried books <treasury> [--opening-file FILE] [--direct] [--rpc URL] [--all]",
  description:
    "Every movement of every asset the treasury holds, with a running balance, and a proof: the opening balance plus every movement must equal the balance the chain reports, at the same ledger. A treasury registered at its creation opens at zero; one registered later needs a stated checkpoint (--opening-file) and then proves only what happened after it. Small incoming transfers are shown as dust, never dropped and always counted. Each payment shows who approved it, read from the transaction itself, and which proposal it came from; a payment with no proposal is called out as made outside Motion Carried. The proof is recomputed on this computer; the pool only supplies the movements it stored. Whatever cannot be proved is said, with the exact ledgers or reason. Mainnet is read only and uses no pool: a classic account is read from Horizon in full; a smart account needs --rpc.",
  positionals: [{ name: "treasury", help: "the treasury address (C or G)" }],
  options: { ...BOOKS_OPTIONS, ...LINES },
  examples: [
    "carried books CABC...",
    "carried books GABC... --network mainnet",
    "carried books CABC... --opening-file checkpoint.json --all",
  ],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const loaded = await loadBooks(ctx, treasury, args.options);
    const lines =
      args.options.all === true ? "all" : ((args.options.lines as number | undefined) ?? 15);
    emit(ctx, renderStatement(loaded.statement, lines), {
      statement: loaded.statement,
      source: loaded.source,
    });
    return loaded.statement.proven ? 0 : 3;
  },
};

export const booksExport: Command = {
  name: "books export",
  summary: "The statement as a CSV file, with stable columns and cells that cannot run as formulas",
  usage:
    "carried books export <treasury> [--out FILE] [--opening-file FILE] [--direct] [--rpc URL]",
  description:
    "One row per movement: date, ledger, transaction, asset, kind, received, sent, balance after, counterparty, muxed id, dust, proposal number and id, approvers and a note. The columns never change order. Any text cell that starts with = + - @ or a tab or return gets a leading apostrophe, so a spreadsheet shows it as text and never runs it. Without --out the CSV goes to standard output.",
  positionals: [{ name: "treasury", help: "the treasury address (C or G)" }],
  options: {
    ...BOOKS_OPTIONS,
    out: { type: "string", value: "FILE", help: "write the CSV here instead of standard output" },
  },
  examples: ["carried books export CABC... --out books.csv"],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const loaded = await loadBooks(ctx, treasury, args.options);
    const csv = statementCsv(loaded.statement);
    const out = args.options.out as string | undefined;
    if (out) {
      writeOut(out, csv);
      emit(
        ctx,
        `Wrote ${csv.split("\n").length - 2} rows to ${out}. ${loaded.statement.proven ? "The statement is proven against the chain." : "The statement is NOT fully proven; run carried books for why."}`,
        { out, proven: loaded.statement.proven },
      );
    } else {
      ctx.io.out(csv);
    }
    return 0;
  },
};

export const booksCheckpoint: Command = {
  name: "books checkpoint",
  summary:
    "Write today's balances as an opening checkpoint, for a treasury the pool did not see created",
  usage: "carried books checkpoint <treasury> --out FILE [--token ASSET ...] [--rpc URL]",
  description:
    "A treasury that was registered after it was created cannot be proved from zero. This reads its balances from the chain at one ledger and writes them as a checkpoint for carried books --opening-file: the statement then proves everything that happens after that ledger, and says nothing before it is proved. Balances are in base units. A classic account's balances are all read; a smart treasury's tokens are not listed on the chain, so XLM, the tokens the pool has seen move and any --token (a contract address, or CODE:ISSUER) are read.",
  positionals: [{ name: "treasury", help: "the treasury address (C or G)" }],
  options: {
    out: { type: "string", value: "FILE", help: "where to write the checkpoint (required)" },
    token: {
      type: "list",
      value: "ASSET",
      help: "another token to include (repeat); a contract address or CODE:ISSUER",
    },
    rpc: { type: "string", value: "URL", help: "Soroban RPC for a smart treasury" },
    direct: { type: "boolean", help: "do not ask the pool which tokens it has seen" },
  },
  examples: ["carried books checkpoint CABC... --out checkpoint.json"],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const out = args.options.out as string | undefined;
    if (!out) throw new UsageError("Give --out FILE for the checkpoint.");
    const cp = await checkpointFromChain(
      ctx,
      treasury,
      args.options,
      (args.options.token as string[] | undefined) ?? [],
    );
    writeOut(out, `${JSON.stringify({ ledger: cp.ledger, balances: cp.balances }, null, 2)}\n`);
    emit(
      ctx,
      `Wrote a checkpoint at ledger ${cp.ledger} with ${Object.keys(cp.balances).length} asset${Object.keys(cp.balances).length === 1 ? "" : "s"} to ${out}.\nUse it with: carried books ${treasury} --opening-file ${out}\nIt states these balances as the opening; nothing before ledger ${cp.ledger} is proved.`,
      { out, ledger: cp.ledger, balances: cp.balances },
    );
    return 0;
  },
};

export const auditPack: Command = {
  name: "audit pack",
  summary: "One file for an auditor: statement, proposals with approvals, approvers, proof result",
  usage: "carried audit pack <treasury> --out FILE [--opening-file FILE] [--direct] [--rpc URL]",
  description:
    "Writes a single JSON file holding the statement and its proof, every proposal the payments came from in the same signed format as carried export (each re-verifies on its own), who approved each payment, and a plain list of what the pack cannot establish. A digest of the content shows later edits; it is not a signature. Anyone can re-check the file against the chain with carried audit verify.",
  positionals: [{ name: "treasury", help: "the treasury address (C or G)" }],
  options: {
    ...BOOKS_OPTIONS,
    out: { type: "string", value: "FILE", help: "where to write the pack (required)" },
  },
  examples: ["carried audit pack CABC... --out audit.json"],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const out = args.options.out as string | undefined;
    if (!out) throw new UsageError("Give --out FILE for the pack.");
    const loaded = await loadBooks(ctx, treasury, args.options);
    let proposals: Awaited<ReturnType<typeof bundlesOf>> = [];
    try {
      proposals = await bundlesOf(ctx, loaded.links);
    } catch (e) {
      throw new Error(
        `The proposals behind the payments could not be fetched from the pool (${e instanceof PoolError ? e.message : String(e)}). A pack without them would claim less than it should, so none was written.`,
      );
    }
    const pack = buildAuditPack({
      statement: loaded.statement,
      provenance: loaded.provenance,
      proposals,
      createdAt: ctx.now(),
    });
    writeOut(out, `${JSON.stringify(pack, null, 2)}\n`);
    emit(
      ctx,
      `Wrote the audit pack to ${out}: ${loaded.statement.assets.length} asset${loaded.statement.assets.length === 1 ? "" : "s"}, ${proposals.length} proposal${proposals.length === 1 ? "" : "s"}, ${loaded.provenance.length} transaction${loaded.provenance.length === 1 ? "" : "s"} with approvers. ${loaded.statement.proven ? "The statement is proven against the chain." : "The statement is NOT fully proven; the pack says why."}\nCheck it again any time with: carried audit verify ${out}`,
      { out, digest: pack.digest, proven: loaded.statement.proven, proposals: proposals.length },
    );
    return 0;
  },
};

export const auditVerify: Command = {
  name: "audit verify",
  summary:
    "Re-check an audit pack against the chain: what still holds, what can no longer be checked",
  usage: "carried audit verify <file> [--rpc URL] [--network testnet|mainnet]",
  description:
    "Does not trust the pack's own results. It checks the file was not edited, redoes every running balance, verifies each proposal and approval inside it, reads the movements from the chain again, recovers the approvers again from the transactions, and checks that the balance on the chain now is the pack's closing balance plus whatever moved since. Each check is reported as holds, failed, or cannot-check with the reason (for example a smart treasury's movements older than the RPC's retention window). Exit status 0 only when nothing failed.",
  positionals: [{ name: "file", help: "the audit pack" }],
  options: {
    rpc: {
      type: "string",
      value: "URL",
      help: "Soroban RPC for a smart treasury (default: the network's public one)",
    },
  },
  examples: ["carried audit verify audit.json"],
  async run(args, ctx) {
    const file = args.positionals[0];
    if (!file) throw new UsageError("Give the audit pack file.");
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      throw new UsageError(
        `Could not read ${file} (${e instanceof Error ? e.message : String(e)}).`,
      );
    }
    let pack: ReturnType<typeof parseAuditPack>;
    try {
      pack = parseAuditPack(text);
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    if (pack.statement.network !== ctx.network.name) {
      throw new UsageError(
        `This pack is for ${pack.statement.network}; add --network ${pack.statement.network}.`,
      );
    }
    const env = booksEnv(ctx, args.options);
    const result = await verifyAuditPack(pack, {
      horizon: env.horizon,
      ...(env.rpc ? { rpc: env.rpc } : {}),
      passphrase: ctx.network.passphrase,
      verifiers:
        ctx.network.name === "testnet"
          ? {
              ed25519: [TESTNET_CONTRACTS.ed25519Verifier],
              webauthn: [TESTNET_CONTRACTS.webauthnVerifier],
            }
          : { ed25519: [], webauthn: [] },
    });
    const mark = {
      holds: "HOLDS      ",
      failed: "FAILED     ",
      "cannot-check": "CANNOT CHECK",
    } as const;
    const human = [
      `Audit pack for ${pack.statement.treasury} (${pack.statement.network}), made ${new Date(pack.createdAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`,
      "",
      ...result.checks.map((c) => `${mark[c.status]} ${c.text}`),
      "",
      result.ok
        ? "Nothing failed. Anything marked CANNOT CHECK is not covered by this check."
        : "Something failed: do not rely on this pack.",
      "",
      "What no pack can establish:",
      ...AUDIT_LIMITS.map((l) => `  ${l}`),
    ].join("\n");
    emit(ctx, human, { ok: result.ok, checks: result.checks });
    return result.ok ? 0 : 1;
  },
};

export const treasuryRegister: Command = {
  name: "treasury register",
  summary: "Ask the pool to keep a treasury's books from now on",
  usage: "carried treasury register <address> [--from-ledger N] [--at-creation]",
  description:
    "Anyone may ask: the pool only reads public chain data. A classic account is read from its creation, so nothing else is needed. For a smart treasury give the ledger it begins at: --from-ledger N is a ledger before it existed and --at-creation says it held nothing then, which lets its statement open at zero and be proved. Without them the pool starts at the latest ledger and the statement will ask for a stated checkpoint. A smart treasury's history is only available for about 7 days on the public RPC, so register one as soon as it is created (the setup commands do it for you). Registering again with an earlier ledger widens the books; a later one changes nothing.",
  positionals: [{ name: "address", help: "the treasury address (C or G)" }],
  options: {
    "from-ledger": { type: "number", value: "N", help: "smart treasury: the first ledger to keep" },
    "at-creation": {
      type: "boolean",
      help: "smart treasury: it was created at that ledger and held nothing before",
    },
  },
  examples: ["carried treasury register CABC... --from-ledger 123456 --at-creation"],
  async run(args, ctx) {
    const address = treasuryAddress(args.positionals[0]);
    const from = args.options["from-ledger"] as number | undefined;
    if (
      StrKey.isValidEd25519PublicKey(address) &&
      (from !== undefined || args.options["at-creation"])
    ) {
      throw new UsageError(
        "A classic account is read from its creation; --from-ledger and --at-creation are for smart treasuries.",
      );
    }
    const { status, created } = await ctx.client(false).registerBook({
      treasury: address,
      ...(from === undefined ? {} : { fromLedger: from }),
      ...(args.options["at-creation"] ? { atCreation: true } : {}),
    });
    emit(
      ctx,
      `${created ? "Registered" : "Already registered"}: the pool keeps books for ${address} (${status.kind}) from ledger ${status.fromLedger || "its creation"}${status.atCreation ? ", opening at zero" : ""}. It has read through ledger ${status.throughLedger || "(not yet)"} and holds ${status.movements} movements.\nRead them with: carried books ${address}`,
      { status, created },
    );
    return 0;
  },
};
