import { readFileSync, statSync } from "node:fs";
import {
  type AuditPack,
  attestationOf,
  type BookStatus,
  bookMessage,
  buildAuditPack,
  bundlesOf,
  contentDigest,
  describeAuditPack,
  MAX_AUDIT_PACK_BYTES,
  type PoolClient,
  PoolError,
  parseAuditPack,
  REPORT_PERIODS,
  type ReportPeriod,
  renderAuditVerification,
  renderSpendingReport,
  renderStatement,
  reportDate,
  signersToday,
  signMessage,
  smartVerifiersOf,
  spendingCsv,
  spendingReport,
  statementCsv,
  treasurySigner,
  withAttestation,
} from "@motion-carried/core";
import { verifyPack } from "@motion-carried/indexer";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { BOOKS_OPTIONS, booksEnv, checkpointFromChain, loadBooks } from "../books.js";
import { CONFIRM_OPTIONS, confirmAction } from "../confirm.js";
import { writeOutput } from "../files.js";
import { knownFromBook, loadBook, payeesDirectory } from "../payees.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import { READ_OPTIONS } from "./authority.js";
import type { Command } from "./command.js";
import { chainReaders, emit, treasuryAddress } from "./shared.js";

const LINES = {
  lines: { type: "number", value: "N", help: "movements shown per asset (default 15)" },
  all: { type: "boolean", help: "show every movement" },
} as const;

export const books: Command = {
  name: "books",
  summary: "A treasury's statement, proved against the chain: movements, balances, dust, approvers",
  usage:
    "carried books <treasury> [--opening-file FILE] [--direct] [--rpc URL] [--timeout SECONDS] [--all]",
  description:
    'Every movement of every asset the treasury holds, with a running balance, and a proof: the opening balance plus every movement must equal the balance the chain reports, at the same ledger. A treasury registered at its creation opens at zero; one registered later needs a stated checkpoint (--opening-file) and then proves only what happened after it. Small incoming transfers are shown as dust, never dropped and always counted. Each payment shows who approved it, read from the transaction itself, and which proposal it came from; a payment for which no proposal is found in the pool that was asked is marked "no proposal found" (it does not say who made it). The proof is recomputed on this computer against the chain. The pool supplies the movements it stored, the ledgers it has read through and its gaps; what an opening at creation rests on is checked against the chain when it still can be, and is labelled as the pool\'s word when it cannot. Whatever cannot be proved is said, with the exact ledgers or reason. Mainnet is read only and uses no pool: a classic account is read from Horizon from its creation for as long as --timeout allows (it says how far it got when that is not enough); a smart account needs --rpc.',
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
      writeOutput(out, csv);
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

export const booksReport: Command = {
  name: "books report",
  summary: "What a treasury paid, by payee and by period, from the books with their proof status",
  usage:
    "carried books report <treasury> [--by month|quarter|year] [--since DATE] [--until DATE] [--csv] [--out FILE] [--direct] [--rpc URL]",
  description:
    "Reads and proves the statement as carried books does, then sums what left the treasury: per period (UTC) and asset, each payee with the number of payments and the total, network fees on their own line, and anything that lowered a balance without paying someone (a trade, a pool, a clawback) marked as not a payment. Every line carries the proof status of its asset, and a report from books that are not proved says so first and exits 3. Payee names come only from the payee book on this machine (carried payee add), never from the pool. It covers what the statement covers: with a checkpoint, nothing before it. --csv writes CSV, --json the same as JSON.",
  positionals: [{ name: "treasury", help: "the treasury address (C or G)" }],
  options: {
    ...BOOKS_OPTIONS,
    by: { type: "string", value: "PERIOD", help: "month (default), quarter or year" },
    since: { type: "string", value: "DATE", help: "from this UTC date, YYYY-MM-DD" },
    until: { type: "string", value: "DATE", help: "through this UTC date, YYYY-MM-DD" },
    csv: { type: "boolean", help: "CSV instead of text" },
    out: { type: "string", value: "FILE", help: "write to this new file instead of printing" },
    "payees-dir": READ_OPTIONS["payees-dir"],
  },
  examples: [
    "carried books report CABC...",
    "carried books report CABC... --by quarter --csv --out spending.csv",
  ],
  async run(args, ctx) {
    const treasury = treasuryAddress(args.positionals[0]);
    const by = (args.options.by as string | undefined) ?? "month";
    if (!(REPORT_PERIODS as readonly string[]).includes(by)) {
      throw new UsageError("--by is month, quarter or year.");
    }
    let since: string | undefined;
    let until: string | undefined;
    try {
      const date = (v: unknown) => (v === undefined ? undefined : reportDate(v as string));
      since = date(args.options.since);
      until = date(args.options.until);
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    const loaded = await loadBooks(ctx, treasury, args.options);
    const dir = payeesDirectory(args.options["payees-dir"] as string | undefined);
    const names = Object.fromEntries(
      knownFromBook(loadBook(dir, ctx.network.name, treasury)).flatMap((p) =>
        p.name ? [[p.address, p.name]] : [],
      ),
    );
    const report = spendingReport(loaded.statement, {
      by: by as ReportPeriod,
      names,
      ...(since !== undefined ? { since } : {}),
      ...(until !== undefined ? { until } : {}),
    });
    const status = report.proven ? 0 : 3;
    const asked =
      args.options.csv === true
        ? spendingCsv(report)
        : ctx.json
          ? `${JSON.stringify({ report, source: loaded.source })}\n`
          : `${renderSpendingReport(report)}\n`;
    const out = args.options.out as string | undefined;
    if (out) {
      writeOutput(out, asked);
      emit(ctx, `Wrote ${out}. ${report.proven ? "PROVEN." : "NOT PROVEN."}`, {
        out,
        proven: report.proven,
        rows: report.rows.length,
      });
    } else {
      ctx.io.out(asked);
    }
    return status;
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
    writeOutput(out, `${JSON.stringify({ ledger: cp.ledger, balances: cp.balances }, null, 2)}\n`);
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
  usage:
    "carried audit pack <treasury> --out FILE [--opening-file FILE] [--direct] [--rpc URL] [--timeout SECONDS]",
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
      proposals = await bundlesOf(ctx.client(false), loaded.links, ctx.now());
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
    writeOutput(out, `${JSON.stringify(pack, null, 2)}\n`);
    emit(
      ctx,
      `Wrote the audit pack to ${out}: ${describeAuditPack({ assets: loaded.statement.assets.length, proposals: proposals.length, transactions: loaded.provenance.length, proven: loaded.statement.proven })}\nCheck it again any time with: carried audit verify ${out}`,
      { out, digest: pack.digest, proven: loaded.statement.proven, proposals: proposals.length },
    );
    return 0;
  },
};

/** The audit pack in a file, for the network of this run. */
function readPack(file: string | undefined, ctx: Parameters<Command["run"]>[1]): AuditPack {
  if (!file) throw new UsageError("Give the audit pack file.");
  let text: string;
  try {
    // A file larger than any real pack is refused before it is read, as the page does.
    if (statSync(file).size > MAX_AUDIT_PACK_BYTES) {
      throw new Error(
        `it is larger than ${MAX_AUDIT_PACK_BYTES / (1024 * 1024)} MB, far more than any audit pack`,
      );
    }
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new UsageError(`Could not read ${file} (${e instanceof Error ? e.message : String(e)}).`);
  }
  let pack: AuditPack;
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
  return pack;
}

/** What judging an attestation needs from this run: the accepted passkey sites and the chain. */
const attesting = (ctx: Parameters<Command["run"]>[1]) => ({
  passkey: ctx.passkey,
  readers: () => chainReaders(ctx),
});

export const auditVerify: Command = {
  name: "audit verify",
  summary:
    "Re-check an audit pack against the chain: what still holds, what can no longer be checked",
  usage: "carried audit verify <file> [--rpc URL] [--network testnet|mainnet]",
  description:
    "Does not trust the pack's own results. It checks the file is internally consistent (its digest matches; that is not a signature), redoes every running balance, builds the statement again from the pack's own movements and compares every total, dust figure, proof result and verdict, verifies each proposal and approval inside it, checks the opening (a classic account's first effect, a smart treasury's creation transaction read again from the chain; a stated opening is reported as CANNOT CHECK), reads the movements from the chain again, recovers the approvers again from the transactions and compares them with every payment line (an outgoing transaction with no approver record is CANNOT CHECK), checks that each payment's proposal is in the pack and executed that transaction, and checks that the balance on the chain now is the pack's closing balance plus whatever moved since. Each check is reported as holds, failed, or cannot-check with the reason (for example a smart treasury's movements older than the RPC's retention window). Exit status 0 only when nothing failed and at least one check against the chain held; 1 when something failed; 3 when nothing failed but nothing could be compared with the chain (for example no network): then the pack is neither confirmed nor refuted. The last line says how many checks could not be made.",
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
    const pack = readPack(args.positionals[0], ctx);
    const result = await verifyPack(await booksEnv(ctx, args.options), pack, attesting(ctx));
    const human = renderAuditVerification(pack, result);
    emit(ctx, human, {
      ok: result.ok,
      checkedAgainstChain: result.checkedAgainstChain,
      checks: result.checks,
    });
    return !result.ok ? 1 : result.checkedAgainstChain ? 0 : 3;
  },
};

/** The status of a kept book, or nothing when the pool shows none to this reader. */
async function readStatus(client: PoolClient, address: string): Promise<BookStatus | undefined> {
  try {
    return await client.bookStatus(address);
  } catch (e) {
    if (e instanceof PoolError && e.code === "not_found") return undefined;
    throw e;
  }
}

export const treasuryRegister: Command = {
  name: "treasury register",
  summary: "Ask the pool to keep a treasury's books from now on",
  usage: "carried treasury register <address> [--creation-tx HASH] [--from-ledger N] [--key NAME]",
  description:
    "Anyone may ask for a treasury the pool does not keep yet: the pool only reads public chain data. What the books open at is never taken on your word. Give the hash of the transaction that created the treasury (--creation-tx) and the pool reads it from the chain, checks that it created this treasury, and opens the books at zero from that ledger, so the statement can be proved. Without it the books have no verified opening and the statement asks for a stated checkpoint. A smart treasury's creation can only be shown for about 7 days on the public RPC, so register one as soon as it is created (the setup commands do it for you). Changing a registration the pool already keeps (an earlier start, or adding the creation proof later) takes the creation transaction, or a proof by a current signer of the treasury: add --key NAME.",
  positionals: [{ name: "address", help: "the treasury address (C or G)" }],
  options: {
    "from-ledger": {
      type: "number",
      value: "N",
      help: "smart treasury: the first ledger to keep (never earlier than the RPC keeps)",
    },
    "creation-tx": {
      type: "string",
      value: "HASH",
      help: "the transaction that created the treasury, so the pool can verify the opening",
    },
    ...KEY_OPTIONS,
  },
  examples: [
    "carried treasury register CABC... --creation-tx 3fa9...",
    "carried treasury register CABC... --from-ledger 123456 --key alice",
  ],
  async run(args, ctx) {
    const address = treasuryAddress(args.positionals[0]);
    const from = args.options["from-ledger"] as number | undefined;
    const creationTx = args.options["creation-tx"] as string | undefined;
    if (StrKey.isValidEd25519PublicKey(address) && from !== undefined) {
      throw new UsageError(
        "A classic account is read from its creation; --from-ledger is for smart treasuries.",
      );
    }
    const signed = args.options.key !== undefined || args.options["key-stdin"] === true;
    let proof: ReturnType<typeof signMessage> | undefined;
    const at = ctx.now();
    if (signed) {
      const signer = await loadSigner(args.options, ctx.network, ctx.io);
      proof = signMessage(
        bookMessage({
          network: ctx.network.name,
          treasury: address,
          fromLedger: from ?? 0,
          creationTx,
          at,
        }),
        signer.keypair,
      );
    }
    const client = ctx.client(false);
    await client.registerBook({
      treasury: address,
      ...(from === undefined ? {} : { fromLedger: from }),
      ...(creationTx ? { creationTx } : {}),
      ...(proof ? { proof, at } : {}),
    });
    // The pool answers a registration without a status, new book or old and private or not, so the
    // status comes from the normal read, which sends any token held.
    const status = await readStatus(client, address);
    if (!status) {
      emit(
        ctx,
        `Registered: the pool keeps books for ${address}, but shows no status without a read token for it. If its reads are private, keep a colleague's token (carried treasury read-token save ${address}) and read them with: carried books ${address}`,
        {},
      );
      return 0;
    }
    const opening = status.atCreation
      ? "opening at zero, verified from its creation"
      : "no verified opening yet (a statement will ask for a checkpoint)";
    emit(
      ctx,
      `Registered: the pool keeps books for ${address} (${status.kind}) from ledger ${status.fromLedger || "the start of its history"}, ${opening}. It has read through ledger ${status.throughLedger || "none yet"} and holds ${status.movements} movements.\nRead them with: carried books ${address}`,
      { status },
    );
    return 0;
  },
};

export const auditAttest: Command = {
  name: "audit attest",
  summary: "Vouch for an audit pack with your signer key, after checking it",
  usage: "carried audit attest <file> --key NAME --out FILE [--rpc URL]",
  description:
    "Checks the pack as carried audit verify does and signs nothing if a check fails or nothing could be compared with the chain. Then, if your key is a current signer of the pack's treasury, it signs a message naming the digest of the pack's content and writes a copy of the pack with your attestation beside the others. An attestation says that this key vouched for exactly this content. It does not say that anything the chain does not hold is true (names, purposes, reasons), and the time in it is your own word: nothing anchors it to the chain. A passkey signer attests on the web app's verify page.",
  positionals: [{ name: "file", help: "the audit pack" }],
  options: {
    out: { type: "string", value: "FILE", help: "where to write the attested pack (required)" },
    rpc: {
      type: "string",
      value: "URL",
      help: "Soroban RPC for a smart treasury (default: the network's public one)",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: ["carried audit attest audit.json --key alice --out audit-alice.json"],
  async run(args, ctx) {
    const pack = readPack(args.positionals[0], ctx);
    const out = args.options.out as string | undefined;
    if (!out) throw new UsageError("Give --out FILE for the attested pack.");
    const result = await verifyPack(await booksEnv(ctx, args.options), pack, attesting(ctx));
    ctx.io.err(renderAuditVerification(pack, result));
    if (!result.ok || !result.checkedAgainstChain) {
      throw new UsageError(
        `Nothing was signed: ${result.ok ? "nothing in this pack could be compared with the chain" : "a check failed"}.`,
      );
    }
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    const at = ctx.now();
    const message = attestationOf(pack, at);
    const proof = signMessage(message, signer.keypair);
    const state = await signersToday(chainReaders(ctx), pack);
    if (!state || !treasurySigner(state, proof, smartVerifiersOf(ctx.network))) {
      throw new UsageError(
        state
          ? `${proof.publicKey} is not a current signer of ${pack.statement.treasury}, so it cannot vouch for this pack. Nothing was written.`
          : "The treasury's signers could not be read, so nothing was written.",
      );
    }
    const digest = contentDigest(pack);
    const open = result.checks.filter((c) => c.status === "cannot-check").length;
    ctx.io.err(
      `\nYou are vouching, as ${proof.publicKey}, for the audit pack ${digest} of ${pack.statement.treasury}.${
        open > 0 ? ` ${open} check${open === 1 ? "" : "s"} above could not be made.` : ""
      }\nThe text signed: ${message}\n`,
    );
    await confirmAction(
      {
        verb: "attest",
        token: digest.slice(0, 8),
        governance: false,
        question: "Vouch for this pack?",
      },
      args.options,
      ctx.io,
    );
    writeOutput(out, `${JSON.stringify(withAttestation(pack, { at, proof }), null, 2)}\n`);
    emit(
      ctx,
      `Wrote ${out} with your attestation. Anyone can check it with: carried audit verify ${out}`,
      { out, digest, attester: proof.publicKey, at },
    );
    return 0;
  },
};
