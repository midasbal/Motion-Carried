import { existsSync, readFileSync } from "node:fs";
import {
  adoptClassicXdr,
  createAdoptedClassicProposal,
  draftOf,
  IntakeRefused,
  loadClassicAccount,
  payeeLinesOf,
  proposalPayments,
  signProposer,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { preflightPayout } from "../payout.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit, showAndConfirm } from "./shared.js";

export const adopt: Command = {
  name: "adopt",
  summary:
    "Take an unsigned classic transaction made elsewhere into a proposal, with its decode and checks",
  usage: "carried adopt <xdr-file | xdr> --treasury ADDRESS --key NAME",
  description:
    "For a transaction built in Lab, a wallet or another tool: it is read as the treasury's own proposal, decoded, its payments are checked against the chain like a composed payout, and after you confirm it is posted to the pool for the signers. It is refused, with the reason, when its source is not the treasury, an operation needs another account's signature, it has no expiry or an expired one, its sequence number is already used, or it holds an operation that cannot be decoded. Signatures already on the envelope are not imported: signed copies are taken in with carried approve --signed-xdr.",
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
    let reasons: string[] = [];
    if (proposalPayments(p).length > 0) {
      const run = await preflightPayout(ctx, {
        kind: "classic",
        treasury,
        lines: payeeLinesOf(p),
        // The transaction already says whether it creates accounts; the check judges it as written.
        allowCreate: true,
        ...(args.options["payees-dir"] ? { payeesDir: args.options["payees-dir"] as string } : {}),
      });
      ctx.io.err(`${run.text}\n`);
      if (!run.report.ok) {
        throw new Error(
          `${run.report.failures} blocked line${run.report.failures === 1 ? "" : "s"} in the adopted transaction: nothing was posted. Rebuild it without them.`,
        );
      }
      reasons = run.report.payees.filter((x) => x.severity === "critical").map((x) => x.message);
    }
    const view = await showAndConfirm(
      ctx,
      p,
      {
        verb: "adopt",
        question: `Post this transaction to the pool as a proposal, as ${signer.keypair.publicKey()}?`,
        ...(reasons.length > 0 ? { reasons } : {}),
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
