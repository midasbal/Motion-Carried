import {
  assertPlainText,
  chooseInnerFee,
  composeClassicPayout,
  createClassicRevocation,
  createSmartPayoutChecked,
  describeBalanceCheck,
  describeFee,
  draftOf,
  highestOpen,
  isClassicChunk,
  loadClassicAccount,
  type PayeeLine,
  type PoolProposal,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  parseBaseFee,
  payeeLinesOf,
  payoutPlanToken,
  planClassicChunks,
  proposalPayments,
  readContractDecimals,
  signProposer,
  slotCollision,
  smartPayoutOf,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  totalsOf,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { type Ctx, NATIVE_UNITS } from "../context.js";
import { listWarnings, openSlots, PAYEE_OPTIONS, preflightPayout, readPayees } from "../payout.js";
import { fetchProposal } from "../private-hint.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit, showAndConfirm } from "./shared.js";

const FEE_OPTION = {
  fee: {
    type: "string",
    value: "STROOPS",
    help: "classic: the fee per operation to put on the transactions, in stroops (default: the network's recent median, at least 100). It is part of what the signers sign; execute wraps the transaction in a fee-bump at the market rate paid by the key that runs it, so a rise in fees later needs no new approvals",
  },
} as const;

function checkFeeText(text: string): void {
  try {
    parseBaseFee(text);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

/**
 * The fee a classic proposal carries, chosen when it is made and shown once, with who pays at
 * execution. A typo is refused before anything is read from the network.
 */
export async function proposalFee(
  ctx: Ctx,
  text: string | undefined,
  operations = 1,
): Promise<string> {
  if (text !== undefined) checkFeeText(text);
  const chosen = await chooseInnerFee(ctx.horizon(), text);
  ctx.io.err(
    `NOTE  ${describeFee(BigInt(chosen.baseFee) * BigInt(operations), operations)} (Signed fee: ${chosen.basis}.)\n`,
  );
  return chosen.baseFee;
}

export const propose: Command = {
  name: "propose",
  summary: "Draft a payout for a treasury, show it, and post it to the pool",
  usage: "carried propose <smart|classic> --treasury ADDRESS --payee ADDRESS:AMOUNT ... --key NAME",
  description:
    "Builds the payout locally (a smart treasury's call tree is recorded against the chain; a classic one is a transaction on the next sequence numbers), decodes it, asks you to confirm, then signs a creator proof with your key and posts it. Amounts are in whole units (12.5 means twelve and a half). A smart treasury needs --rule, the id of the context rule that approves payouts. A payout that does not fit the spending room now is refused, even when it would fit before the approvals expire: run it again once the room is back.",
  positionals: [
    { name: "kind", help: "smart (a C address treasury) or classic (a G address multisig)" },
  ],
  options: {
    treasury: {
      type: "string",
      value: "ADDRESS",
      help: "the treasury: a C address (smart) or a G address (classic)",
    },
    ...PAYEE_OPTIONS,
    "after-open": {
      type: "boolean",
      help: "classic: build on the sequence numbers after the open proposals' (it then waits for them) instead of the next free ones",
    },
    from: {
      type: "string",
      value: "PROPOSAL",
      help: "take the payees from an earlier proposal (run it again), then check everything afresh",
    },
    rule: {
      type: "number",
      value: "ID",
      help: "smart: the context rule id that approves payouts (default 0)",
    },
    "batch-contract": {
      type: "string",
      value: "CONTRACT",
      help: "smart: the treasury's batch payout contract",
    },
    "batch-rule": {
      type: "number",
      value: "ID",
      help: "smart: rule id for the batch contract call (default 0)",
    },
    label: { type: "string", value: "TEXT", help: "a label shown to signers" },
    ...FEE_OPTION,
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried propose classic --treasury GABC... --payee GXYZ...:10.5 --payee GDEF...:3 --key ops",
    "carried propose smart --treasury CABC... --rule 1 --payees-file payees.csv --key ops",
  ],
  async run(args, ctx) {
    const o = args.options;
    if (o.label !== undefined) {
      try {
        assertPlainText(o.label as string, "The label");
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
    }
    const from = o.from as string | undefined;
    let kind = args.positionals[0];
    let treasury = o.treasury as string | undefined;
    let lines: readonly PayeeLine[];
    let duplicates: string[] = [];
    if (from) {
      if (!PROPOSAL_ID_PATTERN.test(from))
        throw new UsageError("Give the full id of the earlier proposal.");
      const prior = (await fetchProposal(ctx, ctx.client(true), from)).proposal;
      kind = prior.kind;
      treasury = prior.treasury;
      // The amounts are written at the token's own scale, read from the chain, not at seven places.
      const priorToken = proposalPayments(prior).find((x) => x.asset.kind === "contract")?.asset;
      const priorDecimals =
        priorToken?.kind === "contract"
          ? await readContractDecimals(
              ctx.rpc(),
              ctx.network,
              TESTNET_READ_SOURCE,
              priorToken.contract,
            )
          : 7;
      if (priorDecimals === undefined) {
        throw new UsageError(
          "The token of that proposal did not report its decimals, so its amounts cannot be written again. Nothing was created.",
        );
      }
      lines = payeeLinesOf(prior, priorDecimals);
      if (lines.length === 0)
        throw new UsageError("That proposal pays nobody, so there is nothing to run again.");
      ctx.io.err(
        `Payees taken from proposal ${prior.id.slice(0, 12)}; the chain is checked again below.\n`,
      );
    } else {
      if (kind !== "smart" && kind !== "classic")
        throw new UsageError(
          "Say which kind: carried propose smart ... or carried propose classic ...",
        );
      if (!treasury) throw new UsageError("--treasury is required.");
      lines = readPayees(o, kind);
      duplicates = listWarnings(o, kind);
    }
    if (kind !== "smart" && kind !== "classic") throw new UsageError("Unknown treasury kind.");
    if (!treasury) throw new UsageError("--treasury is required.");
    if (kind === "smart" && !treasury.startsWith("C"))
      throw new UsageError("A smart treasury is a C address.");
    if (kind === "classic" && !treasury.startsWith("G"))
      throw new UsageError("A classic treasury is a G address.");
    if (kind === "smart" && o.fee !== undefined) {
      throw new UsageError(
        "--fee is for a classic treasury, whose transactions carry the fee the signers sign. A smart treasury's fee is paid by the key that runs it (carried execute --key).",
      );
    }
    if (o.fee !== undefined) checkFeeText(o.fee as string);
    // The fee the transactions will carry is known before the check, which counts it against the treasury's balance.
    const classicFee =
      kind === "classic"
        ? await proposalFee(ctx, o.fee as string | undefined, lines.length)
        : undefined;
    const batchContract = o["batch-contract"] as string | undefined;
    // One token per smart payout: a mixed list is refused before the chain is asked anything.
    if (kind === "smart") smartPayoutOf(lines, ctx.network.passphrase, 7);
    for (const w of duplicates) ctx.io.err(`NOTE  ${w}\n`);
    const run = await preflightPayout(ctx, {
      kind,
      treasury,
      lines,
      allowCreate: o["create-accounts"] === true,
      ...(o.rule !== undefined ? { rule: o.rule as number } : {}),
      ...(batchContract ? { batchContract } : {}),
      ...(o.decimals !== undefined ? { decimals: o.decimals as number } : {}),
      ...(o["payees-dir"] ? { payeesDir: o["payees-dir"] as string } : {}),
      ...(o.lookalike ? { lookalike: o.lookalike as string } : {}),
      ...(classicFee ? { treasuryFee: BigInt(classicFee) * BigInt(lines.length) } : {}),
    });
    ctx.io.err(`${run.text}\n`);
    if (!run.report.ok) {
      throw new Error(
        `${run.report.failures} blocked line${run.report.failures === 1 ? "" : "s"}: nothing was created. Fix or remove them and run the same command again.`,
      );
    }
    // The amounts are read with the token's own decimals, as the chain reports them.
    const decimals = run.decimals;
    const create = new Set(run.report.create);
    const reasons: string[] = run.report.payees
      .filter((x) => x.severity === "critical")
      .map((x) => x.message);
    const firstPayees = [
      ...new Set(run.report.payees.filter((x) => x.code === "first-payment").map((x) => x.address)),
    ];
    const signer = await loadSigner(o, ctx.network, ctx.io);
    const kp = signer.keypair;
    const now = ctx.now();
    let p: Proposal;
    if (kind === "smart") {
      const smart = smartPayoutOf(lines, ctx.network.passphrase, decimals);
      const drafted = await createSmartPayoutChecked(ctx.rpc(), ctx.network, {
        account: treasury,
        creator: kp.publicKey(),
        sourceAccount: TESTNET_READ_SOURCE,
        token: smart.token,
        lines: smart.lines,
        payoutRuleId: (o.rule as number | undefined) ?? 0,
        ...(batchContract
          ? {
              batch: {
                contract: batchContract,
                ruleId: (o["batch-rule"] as number | undefined) ?? 0,
              },
            }
          : {}),
        now,
        directory: TESTNET_POLICIES,
        units: NATIVE_UNITS,
        // The command refuses a payout that fits only later, as its check above does.
        allowFitsLater: false,
        ...(o.label ? { label: o.label as string } : {}),
      });
      p = drafted.proposal;
      for (const l of describeBalanceCheck(drafted.balances)) ctx.io.err(`${l}\n`);
    } else {
      const acct = await loadClassicAccount(ctx.horizon(), treasury);
      const open = await openSlots(ctx, treasury);
      let accountSequence = acct.sequence;
      const needed = planClassicChunks(lines).length;
      if (o["after-open"] === true) {
        accountSequence = highestOpen(open.chunks, BigInt(acct.sequence), now).toString();
        if (accountSequence !== acct.sequence) {
          ctx.io.err(
            `NOTE  Built on sequence numbers after the open proposals' (from ${BigInt(accountSequence) + 1n}): it waits for the numbers before, and cannot run if one of those proposals is abandoned (see: carried slots).\n`,
          );
        }
      } else {
        const clash = slotCollision(open.chunks, BigInt(acct.sequence), needed, now);
        if (clash) {
          ctx.io.err(`NOTE  ${clash.message}\n`);
          reasons.push("it uses a sequence number another open proposal already holds");
        }
      }
      p = composeClassicPayout({
        ...(classicFee ? { baseFee: classicFee } : {}),
        account: treasury,
        creator: kp.publicKey(),
        accountSequence,
        lines,
        create,
        networkPassphrase: ctx.network.passphrase,
        network: ctx.network.name,
        now,
        ...(o.label ? { label: o.label as string } : {}),
      }).proposal;
    }
    ctx.io.err(
      `Totals: ${totalsOf(lines, decimals)
        .map((t) => t.text)
        .join(", ")} to ${lines.length} payee${lines.length === 1 ? "" : "s"}.\n`,
    );
    const view = await showAndConfirm(
      ctx,
      p,
      {
        verb: "propose",
        question: `Post this proposal to the pool as ${kp.publicKey()}?`,
        plan: {
          code: payoutPlanToken(p),
          ...(classicFee ? { flags: `--fee ${classicFee}` } : {}),
        },
        ...(reasons.length > 0 ? { reasons } : {}),
        ...(firstPayees.length > 0 ? { firstPayees } : {}),
      },
      o,
    );
    const posted = await ctx.client(false).create(draftOf(p), signProposer(p, kp));
    emit(
      ctx,
      `Posted proposal ${posted.proposal.id}${posted.number === undefined ? "" : ` (#${posted.number} in this pool, which numbers it itself: the number is not signed)`} (${posted.proposal.status}, ${p.chunks.length} chunk${p.chunks.length === 1 ? "" : "s"}).\nShort id ${view.shortId}. Share the id: signers run carried approve ${posted.proposal.id}`,
      {
        id: posted.proposal.id,
        shortId: view.shortId,
        ...(posted.number === undefined ? {} : { number: posted.number }),
        chunkCount: p.chunks.length,
        status: posted.proposal.status,
      },
    );
    return 0;
  },
};

export const revoke: Command = {
  name: "revoke",
  summary: "Propose a revocation of a pending classic proposal (consumes its sequence number)",
  usage: "carried revoke <proposal-id> --key NAME",
  description:
    "A classic proposal stays valid, with its signatures, until its time bound passes. This builds a second proposal whose only operation moves the account's sequence number past the first one's, so it can never be submitted. It needs the account's LOW threshold, usually fewer signers than the payment. The same property means any one low-threshold signer can invalidate a pending proposal of the account. It is a governance action: --yes is refused.",
  positionals: [{ name: "proposal", help: "id of the classic proposal to revoke" }],
  options: {
    label: { type: "string", value: "TEXT", help: "a label shown to signers" },
    ...FEE_OPTION,
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: ["carried revoke 3f9a...e1c0 --key ops"],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the id of the classic proposal to revoke.");
    const target: PoolProposal = await fetchProposal(ctx, ctx.client(true), id);
    const t = target.proposal;
    if (t.kind !== "classic") {
      throw new UsageError(
        "Only a classic proposal can be revoked by consuming a sequence number. A smart treasury's approvals end by changing its rules or by their expiry.",
      );
    }
    const pending = t.chunks.filter((c) => c.state !== "executed" && isClassicChunk(c.signable));
    if (pending.length === 0)
      throw new UsageError(
        "Every chunk of this proposal has already run; there is nothing to revoke.",
      );
    const seqs = pending.map((c) =>
      isClassicChunk(c.signable) ? BigInt(c.signable.sequence) : 0n,
    );
    const ordered = [...seqs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const first = ordered[0] as bigint;
    const last = ordered[ordered.length - 1] as bigint;
    const baseFee = await proposalFee(ctx, args.options.fee as string | undefined);
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    const p = createClassicRevocation({
      baseFee,
      account: t.treasury,
      creator: signer.keypair.publicKey(),
      sequenceToConsume: first.toString(),
      ...(last > first ? { bumpTo: last.toString() } : {}),
      networkPassphrase: ctx.network.passphrase,
      network: ctx.network.name,
      now: ctx.now(),
      label: (args.options.label as string | undefined) ?? `Revoke proposal ${t.id.slice(0, 12)}`,
    });
    const view = await showAndConfirm(
      ctx,
      p,
      {
        verb: "revoke",
        question: `Post this revocation of ${t.id.slice(0, 12)} to the pool?`,
        alwaysGovernance: true,
        // The person names the proposal they mean to cancel; the revocation's own id does not exist yet.
        token: t.id.slice(0, 12),
        reasons: ["it consumes sequence numbers of the account"],
      },
      args.options,
    );
    const posted = await ctx.client(false).create(draftOf(p), signProposer(p, signer.keypair));
    emit(
      ctx,
      `Posted revocation ${posted.proposal.id}. When it has the account's low threshold of approvals and runs, proposal ${t.id.slice(0, 12)} can no longer be submitted.`,
      {
        id: posted.proposal.id,
        shortId: view.shortId,
        revokes: t.id,
        status: posted.proposal.status,
      },
    );
    return 0;
  },
};

export const rerun: Command = {
  name: "rerun",
  summary: "Draft a new payout from an earlier proposal's payees",
  usage: "carried rerun <proposal-id> --key NAME",
  description:
    "Takes the payees, amounts, assets and memos from an earlier proposal of this treasury and drafts a new proposal from them. Nothing carries over except the list: the whole preflight runs again against the chain as it is now, so an account that has closed or a trustline that was frozen since is caught.",
  positionals: [{ name: "proposal", help: "id of the earlier payout" }],
  options: propose.options,
  examples: ["carried rerun 3f9a...e1c0 --key ops"],
  run: (args, ctx) =>
    propose.run(
      { ...args, positionals: [], options: { ...args.options, from: args.positionals[0] } },
      ctx,
    ),
};
