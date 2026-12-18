import { readFileSync, writeFileSync } from "node:fs";
import {
  executeNextClassicChunk,
  executeSmartProposal,
  exportBundle,
  importBundle,
  nextChunk,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  TESTNET_POLICIES,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { NATIVE_UNITS } from "../context.js";
import { openPayments, preflightPayout, rememberPaid } from "../payout.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit, showAndConfirm } from "./shared.js";

export const execute: Command = {
  name: "execute",
  summary: "Submit a ready proposal to the network, chunk by chunk, paying the fees with your key",
  usage: "carried execute <proposal-id> --key NAME",
  description:
    "Anyone may run a ready proposal: the approvals are what authorize it, your key only pays the fees (a classic treasury pays its own, so it needs no key). Each chunk is revalidated against the chain right before it is sent, sent once, and recorded only when the chain shows it succeeded. It always asks for the short proposal id to be typed; unattended it needs --expect ID (--yes is refused).",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: {
    "skip-preflight": {
      type: "boolean",
      help: "send even when the check against the chain finds a payment that would fail",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried execute 3f9a...e1c0 --key ops",
    "carried execute 3f9a...e1c0 --key-stdin --expect 3f9a1b2c3d4e < payer.txt",
  ],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the proposal id (64 hex characters).");
    const client = ctx.client(true);
    let p: Proposal = (await client.fetch(id)).proposal;
    // A classic transaction is the treasury's own and pays its own fee; only a smart payout needs a payer.
    const payer =
      p.kind === "smart" ? await loadSigner(args.options, ctx.network, ctx.io) : undefined;
    // The chain has moved since the proposal was made: the payout is checked again before anything is sent.
    const open = openPayments(p);
    if (open.lines.length > 0 && args.options["skip-preflight"] !== true) {
      const run = await preflightPayout(ctx, {
        kind: p.kind,
        treasury: p.treasury,
        lines: open.lines,
        createsAccounts: open.creates,
        allowCreate: true,
        label: "Payment",
        ...(p.kind === "smart" ? { decimals: 7 } : {}),
      });
      ctx.io.err(`${run.text}\n`);
      if (!run.report.ok) {
        throw new Error(
          `${run.report.failures} payment${run.report.failures === 1 ? "" : "s"} would fail now: nothing was sent. A classic transaction with one failing payment fails as a whole and still costs its fee. Cancel this proposal and draft it again (carried rerun), or pass --skip-preflight if you have checked the finding is wrong.`,
        );
      }
    }
    await showAndConfirm(
      ctx,
      p,
      {
        verb: "execute",
        question: `Send this proposal's transactions to the ${ctx.network.name}${payer ? `, paying fees as ${payer.keypair.publicKey()}` : ""}?`,
        alwaysGovernance: true,
        reasons: ["execute sends transactions that move funds"],
      },
      args.options,
    );
    const sent = new Set<string>();
    const recorded: string[] = [];
    const recordErrors: string[] = [];
    let queue: Promise<void> = Promise.resolve();
    const note = (q: Proposal): void => {
      for (const c of q.chunks) {
        const tx = c.txHash;
        if (!tx || c.state !== "executed") continue;
        const k = `${c.index}:${c.state}`;
        if (sent.has(k)) continue;
        sent.add(k);
        ctx.io.err(`chunk ${c.index + 1} executed: ${tx}\n`);
        // Only a chunk this executor has itself seen succeed is worth a hint; the pool checks the chain anyway.
        queue = queue.then(async () => {
          try {
            let r = await client.recordExecution(id, c.index, tx);
            for (let again = 0; again < 4 && r.state === "pending"; again++) {
              await new Promise((res) => setTimeout(res, 3000));
              r = await client.recordExecution(id, c.index, tx);
            }
            recorded.push(`chunk ${c.index + 1}: pool says ${r.state}`);
          } catch (e) {
            recordErrors.push(
              `chunk ${c.index + 1}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        });
      }
    };
    if (p.kind === "smart") {
      p = await executeSmartProposal(
        p,
        {
          server: ctx.rpc(),
          network: ctx.network,
          directory: TESTNET_POLICIES,
          payer: (payer as NonNullable<typeof payer>).keypair,
          units: NATIVE_UNITS,
        },
        { onUpdate: note },
      );
    } else {
      while (nextChunk(p)) {
        p = await executeNextClassicChunk(
          p,
          { horizon: ctx.horizon(), network: ctx.network },
          {
            onUpdate: (q) => {
              p = q;
              note(q);
            },
          },
        );
      }
    }
    await queue;
    const final = (await client.fetch(id)).proposal;
    try {
      rememberPaid(ctx, final);
    } catch {
      // The book is a convenience on this machine; a failure to write it never changes the outcome.
    }
    const chunks = final.chunks.map((c) => ({
      state: c.state,
      txHash: c.txHash,
      ledger: c.ledger,
    }));
    emit(
      ctx,
      `The pool shows the proposal ${final.status} (this run: ${p.status}).\n${chunks.map((c, i) => `  chunk ${i + 1} ${c.state}${c.txHash ? ` ${c.txHash}` : ""}`).join("\n")}${recordErrors.length ? `\nThe pool could not be told: ${recordErrors.join("; ")}` : ""}`,
      { local: p.status, status: final.status, recorded, recordErrors, chunks },
    );
    return final.status === "executed" ? 0 : 1;
  },
};

export const exportCommand: Command = {
  name: "export",
  summary: "Write a proposal and its approvals to one file (for another pool, or offline signing)",
  usage: "carried export <proposal-id> --out FILE",
  description:
    "The file holds the proposal, its creator's proof and every approval. Anyone can verify it with carried verify FILE, and it can be imported into any pool.",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: { out: { type: "string", value: "FILE", help: "where to write the file" } },
  examples: ["carried export 3f9a...e1c0 --out payout.json"],
  async run(args, ctx) {
    const id = args.positionals[0];
    const out = args.options.out as string | undefined;
    if (!id || !PROPOSAL_ID_PATTERN.test(id)) throw new UsageError("Give the proposal id.");
    if (!out) throw new UsageError("--out FILE is required.");
    const view = await ctx.client(true).fetch(id);
    const text = exportBundle(view, ctx.now());
    writeFileSync(out, text);
    emit(
      ctx,
      `Wrote ${out} (${text.length} bytes): proposal ${id.slice(0, 12)}, ${view.proposal.approvals.length} approval records.`,
      { id, out, bytes: text.length },
    );
    return 0;
  },
};

export const importCommand: Command = {
  name: "import",
  summary: "Load a proposal file into a pool, with its approvals",
  usage: "carried import <proposal-file>",
  description:
    "Replays the file through the pool's normal API, so the pool checks everything again: the creator's proof, then each approval. A proposal that has already started to execute is refused.",
  positionals: [{ name: "proposal-file", help: "a file made with carried export" }],
  options: {},
  examples: ["carried import payout.json --pool http://127.0.0.1:8787"],
  async run(args, ctx) {
    const file = args.positionals[0];
    if (!file) throw new UsageError("Give a proposal file.");
    const r = await importBundle(ctx.client(true), readFileSync(file, "utf8"));
    const approvers = new Set(r.view.proposal.approvals.map((a) => a.signer)).size;
    emit(
      ctx,
      `Imported proposal ${r.view.proposal.id.slice(0, 12)}: ${r.view.proposal.status}, ${approvers} approver${approvers === 1 ? "" : "s"}${r.skipped.length ? `; skipped: ${r.skipped.map((s) => `${s.signer} (${s.reason})`).join(", ")}` : ""}.`,
      {
        id: r.view.proposal.id,
        status: r.view.proposal.status,
        approvers,
        skipped: r.skipped,
      },
    );
    return 0;
  },
};
