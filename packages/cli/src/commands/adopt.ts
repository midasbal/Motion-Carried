import { existsSync, readFileSync } from "node:fs";
import {
  adoptClassicXdr,
  createAdoptedClassicProposal,
  describeFee,
  draftOf,
  IntakeRefused,
  loadClassicAccount,
  parseClassicProposal,
  signProposer,
  slotCollision,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { openPayments, openSlots, preflightPayout } from "../payout.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit, showAndConfirm } from "./shared.js";

export const adopt: Command = {
  name: "adopt",
  summary:
    "Take an unsigned classic transaction made elsewhere into a proposal, with its decode and checks",
  usage: "carried adopt <xdr-file | xdr> --treasury ADDRESS --key NAME",
  description:
    "For a transaction built in Lab, a wallet or another tool: it is read as the treasury's own proposal, decoded, its payments are checked against the chain like a composed payout, and after you confirm it is posted to the pool for the signers. It is refused, with the reason, when its source is not the treasury, an operation is made on behalf of another account, it has no expiry or an expired one, its sequence number is already used, or it holds an operation that cannot be decoded. The fee is shown as the transaction carries it; by default whoever runs carried execute pays the actual fee, through a fee-bump. Signatures already on the envelope are not imported: signed copies are taken in with carried approve --signed-xdr.",
  positionals: [
    { name: "xdr", help: "a file holding the transaction envelope (base64), or the base64 itself" },
  ],
  options: {
    treasury: { type: "string", value: "ADDRESS", help: "the treasury: a G address" },
    label: { type: "string", value: "TEXT", help: "a label shown to signers" },
    "payees-dir": { type: "string", value: "DIR", help: "where the payee book is kept" },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: ["carried adopt tx.xdr --treasury GABC... --key ops"],
  async run(args, ctx) {
    const what = args.positionals[0];
    const treasury = args.options.treasury as string | undefined;
    if (!what) throw new UsageError("Give the transaction: a file, or its base64 text.");
    if (!treasury) throw new UsageError("--treasury is required.");
    if (ctx.offline)
      throw new UsageError("Adopting reads the chain; it cannot run with --offline.");
    const text = existsSync(what) ? readFileSync(what, "utf8") : what;
    const account = await loadClassicAccount(ctx.horizon(), treasury);
    let taken: ReturnType<typeof adoptClassicXdr>;
    try {
      taken = adoptClassicXdr(text, account, ctx.network.passphrase, ctx.now());
    } catch (e) {
      if (e instanceof IntakeRefused) throw new UsageError(e.message);
      throw e;
    }
    for (const n of taken.notes) ctx.io.err(`NOTE  ${n}\n`);
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    const p = createAdoptedClassicProposal({
      chunk: taken.chunk,
      creator: signer.keypair.publicKey(),
      network: ctx.network.name,
      now: ctx.now(),
      ...(args.options.label ? { label: args.options.label as string } : {}),
    });
    const reasons: string[] = [];
    let firstPayees: string[] = [];
    const tx = parseClassicProposal(taken.chunk);
    ctx.io.err(`${describeFee(BigInt(tx.fee), tx.operations.length)}\n`);
    // Another open proposal on the same sequence number excludes this one: only one of them can ever run.
    const open = await openSlots(ctx, treasury);
    const clash = slotCollision(open.chunks, BigInt(taken.chunk.sequence) - 1n, 1, ctx.now());
    if (clash) {
      ctx.io.err(`NOTE  ${clash.message}\n`);
      reasons.push("it uses a sequence number another open proposal already holds");
    }
    // The check reads payments and account creations. Any other operation is shown in the decode, not checked against the chain.
    const unchecked = [
      ...new Set(
        tx.operations
          .filter((o) => o.type !== "payment" && o.type !== "createAccount")
          .map((o) => o.type),
      ),
    ];
    if (unchecked.length > 0) {
      ctx.io.err(
        `NOTE  This transaction also holds ${unchecked.join(", ")}: the checks against the chain cover payments and account creations only, so read the decode below as the whole story for those.\n`,
      );
      reasons.push(`it holds operations the chain check does not cover (${unchecked.join(", ")})`);
    }
    const { lines, creates } = openPayments(p);
    if (lines.length > 0) {
      const run = await preflightPayout(ctx, {
        kind: "classic",
        treasury,
        lines,
        // The transaction already says which accounts it creates: only those may be missing.
        createsAccounts: creates,
        ...(args.options["payees-dir"] ? { payeesDir: args.options["payees-dir"] as string } : {}),
      });
      ctx.io.err(`${run.text}\n`);
      if (!run.report.ok) {
        throw new Error(
          `${run.report.failures} blocked line${run.report.failures === 1 ? "" : "s"} in the adopted transaction: nothing was posted. Rebuild it without them.`,
        );
      }
      reasons.push(
        ...run.report.payees.filter((x) => x.severity === "critical").map((x) => x.message),
      );
      firstPayees = [
        ...new Set(
          run.report.payees.filter((x) => x.code === "first-payment").map((x) => x.address),
        ),
      ];
    }
    const view = await showAndConfirm(
      ctx,
      p,
      {
        verb: "adopt",
        question: `Post this transaction to the pool as a proposal, as ${signer.keypair.publicKey()}?`,
        ...(reasons.length > 0 ? { reasons } : {}),
        ...(firstPayees.length > 0 ? { firstPayees } : {}),
      },
      args.options,
    );
    const posted = await ctx.client(false).create(draftOf(p), signProposer(p, signer.keypair));
    emit(
      ctx,
      `Posted proposal ${posted.proposal.id} (${posted.proposal.status}). Short id ${view.shortId}. Signers can approve it with carried approve, or you can take in wallet-signed copies with --signed-xdr.`,
      {
        id: posted.proposal.id,
        shortId: view.shortId,
        status: posted.proposal.status,
        notes: taken.notes,
      },
    );
    return 0;
  },
};
