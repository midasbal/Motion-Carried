import { readFileSync } from "node:fs";
import {
  describeBalanceCheck,
  executeNextClassicChunk,
  executeNextSmartChunk,
  executeSmartProposal,
  exportBundle,
  importBundle,
  nextChunk,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  parseBaseFee,
  reconcileSent,
  TESTNET_POLICIES,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { NATIVE_UNITS } from "../context.js";
import { assertFree, writeOutput } from "../files.js";
import { openPayments, preflightPayout, rememberPaid } from "../payout.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import { loadSent, removeSent, sentDirectory, syncSent } from "../sent.js";
import type { Command } from "./command.js";
import { emit, showAndConfirm } from "./shared.js";

/** What a partial run did, in words: which chunk it ran (the one that newly shows as sent or executed) and what is left. */
export function describeNextRun(
  before: Proposal,
  after: Proposal,
): { ran: number | undefined; left: number; text: string } {
  const total = after.chunks.length;
  const was = new Map(before.chunks.map((c) => [c.index, c.state]));
  const changed = after.chunks.find(
    (c) => c.state === "executed" && was.get(c.index) !== "executed",
  );
  const left = after.chunks.filter((c) => c.state !== "executed").length;
  if (!changed) {
    return { ran: undefined, left, text: `No chunk ran. ${left} of ${total} still to run.` };
  }
  const tail =
    left === 0
      ? "That was the last chunk: the proposal is done."
      : `${left} of ${total} chunk${left === 1 ? "" : "s"} still to run: carried execute ${after.id} runs them, or --next runs the next one only.`;
  return {
    ran: changed.index,
    left,
    text: `Ran chunk ${changed.index + 1} of ${total}${changed.txHash ? ` (${changed.txHash})` : ""}. ${tail}`,
  };
}

/** The whole run, or with --next exactly one chunk (a chunk that cannot run is reported as the error it is). */
function executeSmartRunner(nextOnly: boolean): typeof executeSmartProposal {
  return nextOnly ? executeNextSmartChunk : executeSmartProposal;
}

export const execute: Command = {
  name: "execute",
  summary: "Submit a ready proposal to the network, chunk by chunk, paying the fees with your key",
  usage:
    "carried execute <proposal-id> --key NAME   |   carried execute <proposal-id> --fee-payer NAME",
  description:
    "Anyone may run a ready proposal: the approvals are what authorize it, your key only pays the fees (a classic treasury pays its own fee, so it needs no key; --fee-payer lets another account pay it instead, through a fee-bump wrapper that signs nothing else). Each chunk is revalidated against the chain right before it is sent. A transaction is written down on this machine before it is sent, so after a crash or a timeout the next run settles it from the chain before sending anything. A second payment is prevented by the network (the authorization's nonce, the transaction's sequence number), not by that note. A chunk is recorded as paid only when the chain shows it succeeded. It always asks for the short proposal id to be typed; unattended it needs --expect ID (--yes is refused).",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: {
    "skip-preflight": {
      type: "boolean",
      help: "send even when the check against the chain finds a payment that would fail",
    },
    "fee-payer": {
      type: "string",
      value: "NAME",
      help: "classic only: pay the fee from this keystore key instead of the treasury (a fee bump; the key signs only the wrapper)",
    },
    fee: {
      type: "string",
      value: "STROOPS",
      help: "with --fee-payer: stroops per operation to offer (default: twice the network's recent 90th percentile, never below the transaction's own fee)",
    },
    next: {
      type: "boolean",
      help: "smart only: run only the next chunk that is ready, then stop, and say which chunk ran and what is left (approvals can be added between chunks)",
    },
    "state-dir": {
      type: "string",
      value: "DIR",
      help: "where the note of a sent transaction is kept (default ~/.local/state/motion-carried/sent)",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried execute 3f9a...e1c0 --key ops",
    "carried execute 3f9a...e1c0 --fee-payer ops   # classic: another account pays the fee",
    "carried execute 3f9a...e1c0 --key ops --next  # smart: run only the next chunk",
    "carried execute 3f9a...e1c0 --key-stdin --expect 3f9a1b2c3d4e < payer.txt",
  ],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the proposal id (64 hex characters).");
    const client = ctx.client(true);
    let p: Proposal = (await client.fetch(id)).proposal;
    const nextOnly = args.options.next === true;
    if (nextOnly && p.kind !== "smart") {
      throw new UsageError(
        "--next is for a smart treasury's proposal, whose chunks are separate transactions that can be run one at a time. A classic proposal is one transaction per chunk, run in order by carried execute.",
      );
    }
    // A classic transaction is the treasury's own and pays its own fee; only a smart payout needs a payer.
    const payer =
      p.kind === "smart" ? await loadSigner(args.options, ctx.network, ctx.io) : undefined;
    const feePayerName = args.options["fee-payer"] as string | undefined;
    const feeText = args.options.fee as string | undefined;
    if (p.kind === "smart" && (feePayerName || feeText)) {
      throw new UsageError(
        "--fee-payer and --fee are for a classic treasury. A smart treasury is paid for by the key given with --key.",
      );
    }
    if (feeText !== undefined && !feePayerName) {
      throw new UsageError(
        "--fee is the fee a fee-payer offers; it needs --fee-payer. The fee of a classic transaction is part of what the signers signed and cannot be changed here.",
      );
    }
    let baseFee: string | undefined;
    try {
      baseFee = feeText === undefined ? undefined : parseBaseFee(feeText);
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    const feePayer = feePayerName
      ? await loadSigner(
          { ...args.options, key: feePayerName, "key-stdin": false },
          ctx.network,
          ctx.io,
        )
      : undefined;
    // The chain has moved since the proposal was made: the payout is checked again before anything is sent.
    const open = openPayments(p);
    if (open.lines.length > 0 && args.options["skip-preflight"] !== true) {
      const run = await preflightPayout(ctx, {
        kind: p.kind,
        treasury: p.treasury,
        lines: open.lines,
        // Only the destinations this proposal itself creates may be missing; any other missing one was closed since drafting.
        createsAccounts: open.creates,
        label: "Payment",
        // The token's own decimals are read from the chain (the lines carry exact units): nothing is assumed here.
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
        question: `Send this proposal's transactions to the ${ctx.network.name}${payer ? `, paying fees as ${payer.keypair.publicKey()}` : ""}${feePayer ? `, with the fee paid by ${feePayer.keypair.publicKey()}` : ""}?`,
        alwaysGovernance: true,
        reasons: ["execute sends transactions that move funds"],
      },
      args.options,
    );
    // What the pool already shows as paid is not reported to it again.
    const sent = new Set<string>(
      p.chunks.filter((c) => c.state === "executed").map((c) => `${c.index}:${c.state}`),
    );
    const recorded: string[] = [];
    const recordErrors: string[] = [];
    let queue: Promise<void> = Promise.resolve();
    const stateDir = sentDirectory(args.options["state-dir"] as string | undefined);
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
    // Anything this machine sent earlier is settled from the chain first: after a crash or a
    // timeout the transaction may have landed, and nothing is sent until that is known.
    const earlier = loadSent(stateDir, ctx.network.name, p.id);
    for (const name of earlier.unreadable) {
      ctx.io.err(`Could not read the note ${name} in ${stateDir}; it was left alone.\n`);
    }
    const started = p;
    let stop: string | undefined;
    if (earlier.records.length > 0) {
      const settled = await reconcileSent(
        p,
        earlier.records,
        p.kind === "smart" ? { rpc: ctx.rpc() } : { horizon: ctx.horizon() },
        ctx.network,
        ctx.now(),
      );
      for (const r of settled.results) {
        ctx.io.err(
          `Earlier transaction for chunk ${r.chunk + 1} (${r.txHash}): ${r.outcome}${r.detail ? `. ${r.detail}` : ""}\n`,
        );
        if (r.done)
          removeSent(stateDir, { network: ctx.network.name, proposal: p.id, chunk: r.chunk });
        else stop = `Chunk ${r.chunk + 1}: ${r.outcome}.`;
      }
      p = settled.proposal;
      note(p);
    }
    if (stop) {
      await queue;
      throw new Error(
        `${stop} Nothing was sent. A transaction sent from this machine earlier may still land or needs checking; run this command again after it has settled.`,
      );
    }
    const onUpdate = async (q: Proposal): Promise<void> => {
      p = q;
      // The note of a sent transaction is on disk before the transaction is sent.
      syncSent(stateDir, q);
      note(q);
    };
    try {
      if (p.kind === "smart") {
        const run = executeSmartRunner(nextOnly);
        p = await run(
          p,
          {
            server: ctx.rpc(),
            network: ctx.network,
            directory: TESTNET_POLICIES,
            payer: (payer as NonNullable<typeof payer>).keypair,
            units: NATIVE_UNITS,
            horizon: ctx.horizon(),
          },
          {
            onUpdate,
            onBalances: (chunk, balances) => {
              for (const line of describeBalanceCheck(balances)) {
                ctx.io.err(`chunk ${chunk + 1}: ${line}\n`);
              }
            },
          },
        );
      } else {
        while (nextChunk(p)) {
          p = await executeNextClassicChunk(
            p,
            {
              horizon: ctx.horizon(),
              network: ctx.network,
              ...(feePayer ? { feePayer: feePayer.keypair } : {}),
              ...(baseFee ? { baseFee } : {}),
            },
            { onUpdate },
          );
        }
      }
    } catch (e) {
      const left = loadSent(stateDir, ctx.network.name, id).records;
      if (left.length > 0) {
        ctx.io.err(
          `A transaction sent from this machine is noted in ${stateDir} and may still land. Run this command again later: it is settled from the chain before anything is sent.\n`,
        );
      }
      await queue;
      throw e;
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
    if (nextOnly) {
      const d = describeNextRun(started, p);
      emit(
        ctx,
        `${d.text}\n${chunks.map((c, i) => `  chunk ${i + 1} ${c.state}${c.txHash ? ` ${c.txHash}` : ""}`).join("\n")}${recordErrors.length ? `\nThe pool could not be told: ${recordErrors.join("; ")}` : ""}`,
        {
          local: p.status,
          status: final.status,
          ran: d.ran === undefined ? null : d.ran + 1,
          left: d.left,
          recorded,
          recordErrors,
          chunks,
        },
      );
      return d.ran === undefined ? 1 : 0;
    }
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
    "The file holds the proposal, its creator's proof and every approval. Anyone can verify it with carried verify FILE, and it can be imported into any pool. It is created new with mode 600 and never replaces a file or follows a link.",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: { out: { type: "string", value: "FILE", help: "where to write the file" } },
  examples: ["carried export 3f9a...e1c0 --out payout.json"],
  async run(args, ctx) {
    const id = args.positionals[0];
    const out = args.options.out as string | undefined;
    if (!id || !PROPOSAL_ID_PATTERN.test(id)) throw new UsageError("Give the proposal id.");
    if (!out) throw new UsageError("--out FILE is required.");
    assertFree(out);
    const view = await ctx.client(true).fetch(id);
    const text = exportBundle(view, ctx.now());
    writeOutput(out, text);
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
