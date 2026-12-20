import { readFileSync } from "node:fs";
import {
  carriedFee,
  chooseInnerFee,
  chooseMarketFee,
  classicSpendable,
  DEFAULT_LOOKUP,
  describeBalanceCheck,
  executeNextClassicChunk,
  executeNextSmartChunk,
  executeSmartProposal,
  exportBundle,
  feePayerRefusal,
  importBundle,
  isClassicChunk,
  nextChunk,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  parseBaseFee,
  readBaseReserve,
  reconcileSent,
  stroopsAsXlm,
  TESTNET_POLICIES,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { type Ctx, NATIVE_UNITS } from "../context.js";
import { assertFree, writeOutput } from "../files.js";
import { openPayments, preflightPayout, rememberPaid } from "../payout.js";
import { fetchProposal } from "../private-hint.js";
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

/** The likely fee of the transactions still to send, with who pays and at what rate they are offered. Never a maximum. */
export async function describeBump(
  ctx: Ctx,
  p: Proposal,
  payer: string,
  explicit: string | undefined,
): Promise<string> {
  let operations = 0;
  let chunks = 0;
  for (const c of p.chunks) {
    if (c.state === "executed" || !isClassicChunk(c.signable)) continue;
    operations += carriedFee(c.signable.txXdr, ctx.network.passphrase).operations;
    chunks++;
  }
  const horizon = ctx.horizon();
  const likely = await chooseInnerFee(horizon);
  const market = await chooseMarketFee(horizon, explicit);
  // A fee-bump is charged for its operations plus one for the wrapper.
  const stroops = BigInt(likely.baseFee) * BigInt(operations + chunks);
  return `Fee: likely about ${stroopsAsXlm(stroops)} XLM, paid by ${payer} through a fee-bump around each signed transaction, so this run charges the treasury nothing. It is offered at the market rate of this moment, ${market.baseFee} stroops per operation (${market.basis}); the network charges only what the ledger needs.`;
}

/**
 * The most one fee-bump of this proposal can bid, in stroops: the account that pays must hold it above
 * its reserve before the network takes the transaction, although only what the ledger needs is charged.
 */
async function largestBid(ctx: Ctx, p: Proposal, explicit: string | undefined): Promise<bigint> {
  const market = Number((await chooseMarketFee(ctx.horizon(), explicit)).baseFee);
  let worst = 0n;
  for (const c of p.chunks) {
    if (c.state === "executed" || !isClassicChunk(c.signable)) continue;
    const { total, operations } = carriedFee(c.signable.txXdr, ctx.network.passphrase);
    const rate = Math.max(Math.ceil(Number(total) / Math.max(1, operations)), market);
    const bid = BigInt(rate) * BigInt(operations + 1);
    if (bid > worst) worst = bid;
  }
  return worst;
}

/** The whole run, or with --next exactly one chunk (a chunk that cannot run is reported as the error it is). */
function executeSmartRunner(nextOnly: boolean): typeof executeSmartProposal {
  return nextOnly ? executeNextSmartChunk : executeSmartProposal;
}

export const execute: Command = {
  name: "execute",
  summary: "Submit a ready proposal to the network, chunk by chunk, paying the fees with your key",
  usage:
    "carried execute <proposal-id> --key NAME   |   carried execute <proposal-id> --fee-payer NAME   |   carried execute <proposal-id> --no-bump",
  description:
    "Anyone may run a ready proposal: the approvals are what authorize it, your key only pays the fees. A classic proposal carries a modest fee that the signers signed; execute sends each signed transaction unchanged inside a fee-bump that your key (--key, or --fee-payer for a different one) signs and pays at the market rate of the moment, so this run charges the treasury nothing and a rise in fees after signing needs no new approvals. (Anyone who holds the signed pieces can also submit them without a fee-bump; the treasury then pays the fee they carry.) A key whose account is missing, cannot sign alone or cannot cover the largest bid is refused before anything is sent. --no-bump sends the transaction as it was signed instead, with the treasury paying the fee it carries (the signed fee is the only one it can offer, so it can be refused when fees have risen). Each chunk is revalidated against the chain right before it is sent. A transaction is written down on this machine before it is sent, so after a crash or a timeout the next run looks it up from the chain by its hash (a few tries, about fifteen seconds) before sending anything: if it landed, that is recorded; if it failed, the result code is shown; if it is not there and the account has not used its sequence number, the same signed transaction is sent again, which can land only once; otherwise the outcome is reported as unknown with the hash. A second payment is prevented by the network (the authorization's nonce, the transaction's sequence number), not by that note. A chunk is recorded as paid only when the chain shows it succeeded. It always asks for the short proposal id to be typed; unattended it needs --expect ID (--yes is refused).",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: {
    "skip-preflight": {
      type: "boolean",
      help: "send even when the check against the chain finds a payment that would fail",
    },
    "fee-payer": {
      type: "string",
      value: "NAME",
      help: "classic only: pay the fee-bump from this keystore key instead of the one given with --key (the key signs only the wrapper)",
    },
    fee: {
      type: "string",
      value: "STROOPS",
      help: "classic: stroops per operation the fee-bump offers (default: 1.5 times the network's recent 90th percentile, never below the transaction's own fee)",
    },
    "no-bump": {
      type: "boolean",
      help: "classic only: send the transaction as it was signed, with the treasury paying the fee it carries (it is the only fee the signers approved, so it may be too low when fees have risen)",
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
    "carried execute 3f9a...e1c0 --key ops          # classic: your key pays the fee-bump",
    "carried execute 3f9a...e1c0 --fee-payer ops   # classic: a different key pays the fee-bump",
    "carried execute 3f9a...e1c0 --no-bump         # classic: the treasury pays the fee it carries",
    "carried execute 3f9a...e1c0 --key ops --next  # smart: run only the next chunk",
    "carried execute 3f9a...e1c0 --key-stdin --expect 3f9a1b2c3d4e < payer.txt",
  ],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the proposal id (64 hex characters).");
    const client = ctx.client(true);
    let p: Proposal = (await fetchProposal(ctx, client, id)).proposal;
    const nextOnly = args.options.next === true;
    if (nextOnly && p.kind !== "smart") {
      throw new UsageError(
        "--next is for a smart treasury's proposal, whose chunks are separate transactions that can be run one at a time. A classic proposal is one transaction per chunk, run in order by carried execute.",
      );
    }
    const feePayerName = args.options["fee-payer"] as string | undefined;
    const feeText = args.options.fee as string | undefined;
    const noBump = args.options["no-bump"] === true;
    if (p.kind === "smart" && (feePayerName || feeText || noBump)) {
      throw new UsageError(
        "--fee-payer, --fee and --no-bump are for a classic treasury. A smart treasury is paid for by the key given with --key.",
      );
    }
    if (noBump && (feePayerName || feeText !== undefined)) {
      throw new UsageError(
        "--no-bump sends the transaction as it was signed, with the treasury paying the fee it carries; --fee-payer and --fee belong to a fee-bump. Use one or the other.",
      );
    }
    let baseFee: string | undefined;
    try {
      baseFee = feeText === undefined ? undefined : parseBaseFee(feeText);
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    // A smart payout is paid by the key that runs it. A classic one is sent inside a fee-bump paid by that key
    // (or by --fee-payer): the signed fee is only a floor and the key that runs it pays the market rate.
    const keyGiven = args.options.key !== undefined || args.options["key-stdin"] === true;
    if (p.kind === "classic" && !noBump && !feePayerName && !keyGiven) {
      throw new UsageError(
        "A classic payout is sent inside a fee-bump that the key running execute pays at the market rate, so execute needs a funded key: --key NAME (carried key list), --key-stdin for a testnet throwaway key, or --fee-payer NAME for a different one. To send the transaction as it was signed instead, with the treasury paying the fee it carries, give --no-bump.",
      );
    }
    const payer =
      p.kind === "smart" ? await loadSigner(args.options, ctx.network, ctx.io) : undefined;
    const feePayer =
      p.kind === "classic" && !noBump
        ? await loadSigner(
            feePayerName
              ? { ...args.options, key: feePayerName, "key-stdin": false }
              : args.options,
            ctx.network,
            ctx.io,
          )
        : undefined;
    if (feePayer) {
      const payerId = feePayer.keypair.publicKey();
      try {
        const account = await ctx.horizon().loadAccount(payerId);
        const spendable = classicSpendable(account, await readBaseReserve(ctx.horizon()));
        const refusal = feePayerRefusal(
          account,
          payerId,
          spendable,
          await largestBid(ctx, p, baseFee),
        );
        if (refusal) throw new UsageError(`${refusal} Nothing was sent.`);
      } catch (e) {
        if (e instanceof UsageError) throw e;
        if ((e as { response?: { status?: number } }).response?.status === 404) {
          throw new UsageError(
            `The key that would pay the fee-bump, ${payerId}, has no account on the ${ctx.network.name}: fund it first, or use another key. Nothing was sent.`,
          );
        }
        throw e;
      }
    }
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
              await ctx.pause(3000);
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
    // Anything this machine sent earlier is settled from the chain first, before the payout is
    // checked again: after a crash or a timeout the transaction may have landed, and a check that
    // ran first would call its payments failures. Nothing is sent until that is known.
    const lookup = { ...DEFAULT_LOOKUP, pause: ctx.pause };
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
        lookup,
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
    // What the treasury itself would pay: nothing under a fee-bump, the fee the transactions carry without one.
    let treasuryFee = 0n;
    if (p.kind === "classic" && noBump) {
      for (const c of p.chunks) {
        if (c.state !== "executed" && isClassicChunk(c.signable)) {
          treasuryFee += carriedFee(c.signable.txXdr, ctx.network.passphrase).total;
        }
      }
    }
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
        ...(p.kind === "classic" ? { treasuryFee } : {}),
        // The token's own decimals are read from the chain (the lines carry exact units): nothing is assumed here.
      });
      ctx.io.err(`${run.text}\n`);
      if (!run.report.ok) {
        throw new Error(
          `${run.report.failures} payment${run.report.failures === 1 ? "" : "s"} would fail now: nothing was sent. A classic transaction with one failing payment fails as a whole and still costs its fee. Cancel this proposal and draft it again (carried rerun), or pass --skip-preflight if you have checked the finding is wrong.`,
        );
      }
    }
    if (feePayer) {
      ctx.io.err(`${await describeBump(ctx, p, feePayer.keypair.publicKey(), baseFee)}\n`);
    } else if (p.kind === "classic") {
      ctx.io.err(
        `Fee: ${stroopsAsXlm(treasuryFee)} XLM, the fee the signed transactions carry, paid by the treasury (--no-bump): it is the only fee the signers approved, so a rise in fees since signing can make the network refuse it.\n`,
      );
    }
    await showAndConfirm(
      ctx,
      p,
      {
        verb: "execute",
        question: `Send this proposal's transactions to the ${ctx.network.name}${payer ? `, paying fees as ${payer.keypair.publicKey()}` : ""}${feePayer ? `, with the fee-bump paid by ${feePayer.keypair.publicKey()}` : ""}?`,
        alwaysGovernance: true,
        reasons: ["execute sends transactions that move funds"],
      },
      args.options,
    );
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
            { onUpdate, lookup },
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
    const view = await fetchProposal(ctx, ctx.client(true), id);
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
